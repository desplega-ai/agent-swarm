#!/usr/bin/env bun
/**
 * Rerunnable end-to-end session-switch benchmark (SQLite and Postgres, 10k+ sessions).
 *
 * Creates its own database (a new temp SQLite file, or a new Postgres database in a
 * temp cluster), seeds 10,000+ sessions, starts the local API on it and the dashboard
 * UI unless --ui-url is supplied, runs 12 cold sidebar switches + 24 warm tab
 * switches in headless Chromium, then cold switches on 30 and 90 task sessions (the
 * long-session case), and prints ONE JSON line on stdout:
 *
 *   {"backend":"sqlite","sessions":10000,"switchP50Ms":...,"switchP95Ms":...,"apiP95Ms":...,"renderP95Ms":...,"long":{...}}
 *
 * The long-session case opens each session in a fresh page (nothing cached), once with
 * the pointer landing on the row as it clicks (`direct`) and once after a 600 ms hover
 * (`hovered`, where the hover prefetch already holds the data). Per switch, from the click:
 *   - highlight: the row shows as open.
 *   - taskText:  the newest answer's text is painted.
 *   - paint:     the viewport is complete: the text and the answer's file (its extras).
 *
 * All progress logs go to stderr. Pass --out <file> for the full breakdown (cold/warm,
 * per-route counts, direct API microbench). The database is removed after the run
 * (kept with --keep-tmp). There is no flag to point the bench at an existing database.
 *
 * Usage:
 *   bun scripts/bench/session-switch.ts --backend sqlite
 *   bun scripts/bench/session-switch.ts --backend postgres
 */
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { chromium, type Page } from "playwright-core";
import type { SeedManifest, TargetSessionInfo } from "./session-switch-seed";

interface Stats {
  count: number;
  p50: number;
  p95: number;
  mean: number;
  max: number;
}

interface LongSample {
  taskCount: number;
  mode: "direct" | "hovered";
  highlightMs: number;
  taskTextMs: number;
  paintMs: number;
  /** The click until the session response with the task text arrived. 0 when the hover had it. */
  fetchMs: number;
  /** Main-thread time from the click until the full paint (Chromium's own counters). */
  scriptMs: number;
  styleMs: number;
  layoutMs: number;
  longestTaskMs: number;
  domNodes: number;
  requestCount: number;
}

interface SwitchSample {
  kind: "cold" | "warm";
  sessionId: string;
  title: string;
  taskCount: number;
  initialReadState: "read" | "unread";
  clickToPaintMs: number;
  apiWaitMs: number;
  renderMs: number;
  wallMs: number;
  longTaskMs: number;
  requestCount: number;
  requestsByRoute: Record<string, number>;
  apiLatenciesMs: { route: string; status: number; ms: number }[];
}

const defaultRepoRoot = resolve(import.meta.dir, "../..");
const seedScriptPath = resolve(import.meta.dir, "session-switch-seed.ts");

let label = "bench";
const log = (...parts: unknown[]) => console.error(`[bench:${label}]`, ...parts);

function parseBenchArgs() {
  const { values } = parseArgs({
    options: {
      backend: { type: "string" },
      roots: { type: "string", default: "10000" },
      "ui-url": { type: "string" },
      "repo-dir": { type: "string" },
      "build-ui": { type: "boolean", default: false },
      chromium: { type: "string" },
      label: { type: "string" },
      out: { type: "string" },
      "keep-tmp": { type: "boolean", default: false },
      "long-rounds": { type: "string", default: "3" },
      "long-only": { type: "boolean", default: false },
      "cpu-profile": { type: "string" },
      "cpu-slowdown": { type: "string", default: "1" },
    },
  });
  return values;
}

type BenchArgs = ReturnType<typeof parseBenchArgs>;

function resolveBackend(args: BenchArgs): "sqlite" | "postgres" {
  if (args.backend === "sqlite" || args.backend === "postgres") return args.backend;
  if (args.backend) {
    console.error(`Invalid --backend "${args.backend}". Expected "sqlite" or "postgres".`);
    process.exit(1);
  }
  return "sqlite";
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

function stats(samples: number[]): Stats {
  if (samples.length === 0) return { count: 0, p50: 0, p95: 0, mean: 0, max: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
  return {
    count: sorted.length,
    p50: round(at(0.5)),
    p95: round(at(0.95)),
    mean: round(sorted.reduce((s, n) => s + n, 0) / sorted.length),
    max: round(sorted[sorted.length - 1]!),
  };
}

function findChromium(explicitChromium?: string): string | undefined {
  if (explicitChromium) return explicitChromium;
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  const base = "/opt/playwright";
  if (existsSync(base)) {
    const link = `${base}/chromium`;
    if (existsSync(link)) return link;
    for (const entry of readdirSync(base).sort().reverse()) {
      const candidate = `${base}/${entry}/chrome-linux64/chrome`;
      if (existsSync(candidate)) return candidate;
      const candidate2 = `${base}/${entry}/chrome-linux/chrome`;
      if (existsSync(candidate2)) return candidate2;
    }
  }
  return undefined;
}

async function freePort(): Promise<number> {
  return new Promise<number>((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("Could not allocate local TCP port")));
        return;
      }
      const { port } = addr;
      server.close(() => resolvePort(port));
    });
  });
}

export function findPostgresBinDir(): string | null {
  const fromPath = Bun.which("initdb");
  if (fromPath) return resolve(fromPath, "..");
  const pgRoot = "/usr/lib/postgresql";
  if (existsSync(pgRoot)) {
    const versions = readdirSync(pgRoot)
      .filter((v) => /^\d+$/.test(v))
      .sort((a, b) => Number(b) - Number(a));
    for (const v of versions) {
      const dir = join(pgRoot, v, "bin");
      if (existsSync(join(dir, "initdb")) && existsSync(join(dir, "pg_ctl"))) {
        return dir;
      }
    }
  }
  return null;
}

export function redactConnectionStrings(text: string, extraSecrets?: readonly string[]): string {
  let out = text;
  if (extraSecrets) {
    for (const secret of extraSecrets) {
      if (secret) out = out.split(secret).join("<redacted-postgres-url>");
    }
  }
  out = out.replace(/postgres(?:ql)?:\/\/[^\s"'`<>]+/gi, "<redacted-postgres-url>");
  out = out.replace(/\b(password|passwd|pwd|secret|token)=[^\s"'`&;]+/gi, "$1=<redacted>");
  return out;
}

export function redactCommand(cmd: readonly string[], extraSecrets?: readonly string[]): string {
  const masked: string[] = [];
  for (let i = 0; i < cmd.length; i++) {
    const arg = cmd[i]!;
    const prev = i > 0 ? cmd[i - 1] : undefined;
    if (prev === "--postgres" || prev === "--database-url") {
      masked.push("<redacted-postgres-url>");
      continue;
    }
    if (arg.startsWith("--postgres=")) {
      masked.push("--postgres=<redacted-postgres-url>");
      continue;
    }
    if (arg.startsWith("--database-url=")) {
      masked.push("--database-url=<redacted-postgres-url>");
      continue;
    }
    masked.push(redactConnectionStrings(arg, extraSecrets));
  }
  return masked.join(" ");
}

const DB_AMBIENT_ENV_KEYS = [
  "DATABASE_URL",
  "DATABASE_PATH",
  "BENCH_POSTGRES_URL",
  "PGHOST",
  "PGPORT",
  "PGUSER",
  "PGPASSWORD",
  "PGDATABASE",
  "PGURI",
  "PGPASSFILE",
  "PGSERVICE",
] as const;

function buildSeedEnv(extra: Record<string, string> = {}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const key of DB_AMBIENT_ENV_KEYS) {
    delete env[key];
  }
  return { ...env, ...extra };
}

async function runCmd(
  cmd: string[],
  opts: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    quiet?: boolean;
    redact?: readonly string[];
  } = {},
): Promise<void> {
  const proc = Bun.spawn(cmd, {
    cwd: opts.cwd,
    env: opts.env,
    stdout: opts.quiet ? "pipe" : "pipe",
    stderr: "pipe",
  });
  const [outText, errText, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const safeOut = redactConnectionStrings(outText, opts.redact);
  const safeErr = redactConnectionStrings(errText, opts.redact);
  if (!opts.quiet) {
    if (safeOut.trim()) process.stderr.write(safeOut);
    if (safeErr.trim()) process.stderr.write(safeErr);
  }
  if (exitCode !== 0) {
    if (opts.quiet) {
      if (safeOut.trim()) process.stderr.write(safeOut);
      if (safeErr.trim()) process.stderr.write(safeErr);
    }
    throw new Error(`Command failed (${exitCode}): ${redactCommand(cmd, opts.redact)}`);
  }
}

interface EphemeralPostgres {
  url: string;
  stop: () => Promise<void>;
}

export async function startEphemeralPostgres(tmpDir: string): Promise<EphemeralPostgres> {
  const binDir = findPostgresBinDir();
  if (!binDir) {
    throw new Error(
      "Postgres binaries (initdb/pg_ctl) not found. Install local Postgres binaries: the bench runs on a temporary cluster it creates.",
    );
  }
  const pgDir = join(tmpDir, "pg");
  const dataDir = join(pgDir, "data");
  const logFile = join(pgDir, "postgres.log");
  mkdirSync(pgDir, { recursive: true });
  const port = await freePort();

  log(`initializing ephemeral Postgres cluster on 127.0.0.1:${port}`);
  await runCmd(
    [
      join(binDir, "initdb"),
      "-D",
      dataDir,
      "--username=postgres",
      "--auth=trust",
      "--encoding=UTF8",
      "--locale=C",
    ],
    { quiet: true },
  );

  writeFileSync(
    join(dataDir, "postgresql.conf"),
    `${readFileSync(join(dataDir, "postgresql.conf"), "utf8")}\nlisten_addresses = '127.0.0.1'\nport = ${port}\nunix_socket_directories = '${pgDir}'\nmax_connections = 100\nfsync = off\n`,
  );

  await runCmd([join(binDir, "pg_ctl"), "-D", dataDir, "-l", logFile, "start", "-w", "-t", "60"], {
    quiet: true,
  });

  return {
    url: `postgres://postgres@127.0.0.1:${port}/bench`,
    stop: async () => {
      await runCmd([join(binDir, "pg_ctl"), "-D", dataDir, "-m", "fast", "stop"], {
        quiet: true,
      }).catch(() => {});
    },
  };
}

async function startLocalApi(opts: {
  repoDir: string;
  tmpDir: string;
  apiKey: string;
  uiOrigin?: string;
  sqlitePath?: string;
  postgresUrl?: string;
}): Promise<{ url: string; stop: () => Promise<void> }> {
  const port = await freePort();
  const homeDir = join(opts.tmpDir, "home");
  const apiLogPath = join(opts.tmpDir, "api.log");
  mkdirSync(homeDir, { recursive: true });

  const env: Record<string, string> = {};
  for (const key of ["PATH", "TMPDIR", "USER", "SHELL", "LANG"]) {
    const val = process.env[key];
    if (val) env[key] = val;
  }
  env.HOME = homeDir;
  env.SWARM_WORKSPACE_DIR = join(homeDir, "workspace");
  env.PORT = String(port);
  env.API_KEY = opts.apiKey;
  env.AGENT_SWARM_API_KEY = opts.apiKey;
  env.NODE_ENV = "test";
  env.HEARTBEAT_DISABLE = "true";
  env.SWARM_DEV_MODE = "true";
  env.TELEMETRY_ENABLED = "false";
  env.MULTI_RUNTIME_ENABLED = "false";
  env.SWARM_ORG_NAME = "Bench Organization";
  if (opts.uiOrigin) {
    env.APP_URL = opts.uiOrigin;
    env.CORS_ALLOWED_ORIGINS = opts.uiOrigin;
  }
  if (opts.postgresUrl) {
    env.DATABASE_URL = opts.postgresUrl;
    env.DATABASE_PATH = "";
  } else if (opts.sqlitePath) {
    // Explicit empty DATABASE_URL + --no-env-file prevent Bun from auto-loading
    // DATABASE_URL from <repoDir>/.env and silently switching to Postgres.
    env.DATABASE_URL = "";
    env.DATABASE_PATH = opts.sqlitePath;
  }

  const logWriter = Bun.file(apiLogPath).writer();
  const child = Bun.spawn(["bun", "--no-env-file", "--no-orphans", "run", "src/http.ts"], {
    cwd: opts.repoDir,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });

  const drainStream = (stream: ReadableStream<Uint8Array>) =>
    (async () => {
      for await (const chunk of stream) logWriter.write(chunk);
    })();
  const drains = Promise.all([drainStream(child.stdout), drainStream(child.stderr)])
    .then(() => undefined)
    .finally(() => logWriter.end());

  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 60_000;
  let healthy = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    try {
      const res = await fetch(`${url}/health`);
      if (res.ok) {
        healthy = true;
        break;
      }
    } catch {
      // still starting
    }
    await Bun.sleep(150);
  }

  if (!healthy) {
    child.kill("SIGTERM");
    await child.exited.catch(() => {});
    await drains.catch(() => {});
    const tail = existsSync(apiLogPath)
      ? redactConnectionStrings(
          readFileSync(apiLogPath, "utf8").split("\n").slice(-30).join("\n"),
          opts.postgresUrl ? [opts.postgresUrl] : undefined,
        )
      : "";
    throw new Error(`API failed to start on ${url} (exit=${child.exitCode}):\n${tail}`);
  }

  log(`started local API on ${url} (${opts.repoDir})`);
  return {
    url,
    stop: async () => {
      if (child.exitCode === null) {
        child.kill("SIGTERM");
        const exited = await Promise.race([
          child.exited.then(() => true),
          Bun.sleep(5000).then(() => false),
        ]);
        if (!exited) {
          child.kill("SIGKILL");
          await child.exited.catch(() => {});
        }
      }
      await drains.catch(() => {});
    },
  };
}

async function startLocalUi(opts: {
  repoDir: string;
  forceBuild: boolean;
}): Promise<{ url: string; stop: () => void }> {
  const uiDir = join(opts.repoDir, "apps/ui");
  const distDir = join(uiDir, "dist");
  const indexHtml = join(distDir, "index.html");

  if (opts.forceBuild || !existsSync(indexHtml)) {
    log(`building dashboard UI in ${uiDir}...`);
    await runCmd(["bun", "run", "build:bundle"], {
      cwd: uiDir,
      env: {
        ...process.env,
        VITE_API_URL: "",
        VITE_API_KEY: "",
        VITE_DEMO_MODE: "",
      },
      quiet: true,
    });
  }

  const resolvedDist = resolve(distDir);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const pathname = decodeURIComponent(new URL(req.url).pathname);
      const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
      const candidate = resolve(resolvedDist, rel);
      if (
        candidate.startsWith(resolvedDist) &&
        existsSync(candidate) &&
        statSync(candidate).isFile()
      ) {
        return new Response(Bun.file(candidate));
      }
      return new Response(Bun.file(indexHtml));
    },
  });

  const url = `http://127.0.0.1:${server.port}`;
  log(`serving dashboard UI from ${distDir} on ${url}`);
  return {
    url,
    stop: () => {
      server.stop(true);
    },
  };
}

function normalizeRoute(method: string, urlStr: string): string {
  const u = new URL(urlStr);
  const p = u.pathname
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ":id")
    .replace(/\/benchuser\d+/g, "/:userId");
  return `${method} ${p}`;
}

async function benchApiEndpoints(apiUrl: string, apiKey: string, manifest: SeedManifest) {
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    "x-swarm-user-id": manifest.userId,
    "Content-Type": "application/json",
  };

  async function timedGet(path: string): Promise<{ status: number; ms: number; bytes: number }> {
    const t0 = performance.now();
    const res = await fetch(`${apiUrl}${path}`, { headers });
    const text = await res.text();
    return { status: res.status, ms: performance.now() - t0, bytes: text.length };
  }

  // Warm up 2 requests
  await timedGet(`/api/sessions/${manifest.targets[0]!.id}`);
  await timedGet(`/api/session-tree?show=mine&showSource=ui`);

  // Payload of the long sessions: what a paged session API would save.
  const longPayload: Record<string, { ms: Stats; bytes: number; gzipBytes: number }> = {};
  for (const taskCount of new Set(manifest.longTargets.map((t) => t.taskCount))) {
    const samples: number[] = [];
    let bytes = 0;
    let gzipBytes = 0;
    for (const target of manifest.longTargets.filter((t) => t.taskCount === taskCount)) {
      for (let i = 0; i < 5; i++) {
        const t0 = performance.now();
        const res = await fetch(`${apiUrl}/api/sessions/${target.id}`, { headers });
        const text = await res.text();
        samples.push(performance.now() - t0);
        bytes = Buffer.byteLength(text);
        gzipBytes = Bun.gzipSync(text).byteLength;
      }
    }
    longPayload[`${taskCount} tasks`] = { ms: stats(samples), bytes, gzipBytes };
  }

  const detailSamples: number[] = [];
  const detailBytes: number[] = [];
  const sharesSamples: number[] = [];
  const steeringSamples: number[] = [];
  const filesSamples: number[] = [];
  const treeSamples: number[] = [];
  const listSamples: number[] = [];

  for (const target of manifest.targets) {
    const d = await timedGet(`/api/sessions/${target.id}`);
    if (d.status !== 200) throw new Error(`GET /api/sessions/${target.id} -> ${d.status}`);
    detailSamples.push(d.ms);
    detailBytes.push(d.bytes);

    const sh = await timedGet(`/api/sessions/${target.id}/shares`);
    if (sh.status !== 200) throw new Error(`GET /api/sessions/${target.id}/shares -> ${sh.status}`);
    sharesSamples.push(sh.ms);

    const st = await timedGet(`/api/tasks/${target.id}/steering-messages`);
    if (st.status !== 200) throw new Error(`GET steering -> ${st.status}`);
    steeringSamples.push(st.ms);

    const fl = await timedGet(`/api/fs/tasks/${target.id}/files`);
    if (fl.status !== 200) throw new Error(`GET files -> ${fl.status}`);
    filesSamples.push(fl.ms);
  }

  for (let i = 0; i < 15; i++) {
    const tr = await timedGet("/api/session-tree?show=mine&showSource=ui");
    if (tr.status !== 200) throw new Error(`GET /api/session-tree -> ${tr.status}`);
    treeSamples.push(tr.ms);

    const ls = await timedGet(
      "/api/sessions?scope=tree&limit=20&triage=inbox&show=mine&showSource=ui",
    );
    if (ls.status !== 200) throw new Error(`GET /api/sessions -> ${ls.status}`);
    listSamples.push(ls.ms);
  }

  return {
    "GET /api/sessions/:id": stats(detailSamples),
    "GET /api/sessions/:id (bytes)": stats(detailBytes),
    "GET /api/sessions/:id/shares": stats(sharesSamples),
    "GET /api/tasks/:id/steering-messages": stats(steeringSamples),
    "GET /api/fs/tasks/:id/files": stats(filesSamples),
    "GET /api/session-tree": stats(treeSamples),
    "GET /api/sessions (inbox page)": stats(listSamples),
    sessionSwitchApi: stats([...detailSamples, ...listSamples]),
    longPayload,
  };
}

/** Dashboard auth and Sessions v2 preferences, set before the page loads. */
async function seedDashboardStorage(
  page: Page,
  auth: { apiUrl: string; apiKey: string; userId: string },
) {
  await page.addInitScript(({ apiUrl, apiKey, userId }) => {
    const connId = "bench-conn";
    localStorage.setItem(
      "agent-swarm-connections",
      JSON.stringify({
        connections: [{ id: connId, name: "Bench", apiUrl, apiKey }],
        activeId: connId,
      }),
    );
    localStorage.setItem(`swarm:v1:${apiUrl}:current-user`, userId);
    localStorage.setItem("agent-swarm-sessions-v2-guide", "off");
    localStorage.setItem("sessions:legacy", "false");
    localStorage.setItem(
      `swarm:feedback-popup:v1:${apiUrl}:${userId}`,
      JSON.stringify({
        version: 1,
        lastSubmittedAt: null,
        lastDismissedAt: new Date().toISOString(),
        submissionCount: 0,
      }),
    );
    localStorage.setItem(`swarm:v1:${apiUrl}:github-star-nudge:${userId}:done`, "1");
    const year = new Date().getFullYear();
    localStorage.setItem(`swarm:v1:${apiUrl}:wrapped-auto-open:${year}:${userId}`, "1");
    localStorage.setItem(`swarm:v1:${apiUrl}:wrapped-auto-open:${year - 1}:${userId}`, "1");
    // Clear any persisted query cache from earlier runs so cold starts are clean.
    localStorage.removeItem("agent-swarm-query-cache-v1");
  }, auth);
}

/** Cold switches on the long sessions, each in a fresh browser context. */
async function benchLongSessions(
  apiUrl: string,
  apiKey: string,
  uiUrl: string,
  manifest: SeedManifest,
  options: { rounds: number; cpuSlowdown: number; cpuProfileDir?: string; chromium?: string },
): Promise<LongSample[]> {
  const browser = await chromium.launch({
    executablePath: findChromium(options.chromium),
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
    headless: true,
  });
  const samples: LongSample[] = [];
  try {
    for (let round_ = 0; round_ < options.rounds; round_++) {
      for (const target of manifest.longTargets) {
        for (const mode of ["direct", "hovered"] as const) {
          const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
          const page = await context.newPage();
          await seedDashboardStorage(page, { apiUrl, apiKey, userId: manifest.userId });
          await page.goto(`${uiUrl}/sessions`, { waitUntil: "domcontentloaded" });
          const row = page.locator(`[role="treeitem"]`, { hasText: target.title }).first();
          const showMore = page
            .locator(`[role="treeitem"]`, { hasText: /^Show \d+ more$/ })
            .first();
          await page.waitForSelector(`[role="treeitem"]`);
          while (!(await row.isVisible())) {
            await showMore.click();
            await page.waitForTimeout(300);
          }
          await row.scrollIntoViewIfNeeded();
          // The page's own first queries settle, so the numbers hold only the switch.
          await page.waitForTimeout(1200);

          const cdp = await context.newCDPSession(page);
          await cdp.send("Performance.enable");
          if (options.cpuSlowdown > 1) {
            await cdp.send("Emulation.setCPUThrottlingRate", { rate: options.cpuSlowdown });
          }
          const counters = async () => {
            const { metrics } = await cdp.send("Performance.getMetrics");
            return Object.fromEntries(metrics.map((m) => [m.name, m.value]));
          };
          if (mode === "hovered") {
            await row.hover();
            await page.waitForTimeout(600);
          }
          let requestCount = 0;
          page.on("request", (req) => {
            if (req.url().startsWith(apiUrl) && req.method() !== "OPTIONS") requestCount++;
          });
          await page.evaluate(
            ({ title, marker, sessionId }) => {
              const w = window as unknown as { __longSwitch: Promise<unknown> };
              w.__longSwitch = new Promise((resolveSwitch, rejectSwitch) => {
                const longTasks: number[] = [];
                new PerformanceObserver((list) => {
                  for (const entry of list.getEntries()) longTasks.push(entry.duration);
                }).observe({ type: "longtask" });
                performance.clearResourceTimings();
                let clickedAt = 0;
                document.addEventListener(
                  "click",
                  (event) => {
                    clickedAt ||= event.timeStamp;
                  },
                  { capture: true, once: true },
                );
                const at: Record<string, number> = {};
                const checks: Record<string, () => boolean> = {
                  highlight: () =>
                    !!document
                      .querySelector('[role="treeitem"][data-open="true"]')
                      ?.textContent?.includes(title),
                  taskText: () =>
                    [...document.querySelectorAll("[data-outcome-text]")].some((el) =>
                      el.textContent?.includes(`${marker}_NEWEST`),
                    ),
                  paint: () =>
                    [...document.querySelectorAll('[data-slot="swarm-reply"]')].some(
                      (el) =>
                        el.textContent?.includes(`${marker}_NEWEST`) &&
                        el.textContent.includes(`${marker}-report`),
                    ),
                };
                const tick = () => {
                  if (clickedAt) {
                    for (const [name, check] of Object.entries(checks)) {
                      if (at[name] !== undefined || !check()) continue;
                      at[name] = -1;
                      // The next task after this frame: the change is on screen.
                      const channel = new MessageChannel();
                      channel.port1.onmessage = () => {
                        at[name] = performance.now() - clickedAt;
                        if (name !== "paint") return;
                        const detail = performance
                          .getEntriesByType("resource")
                          .filter((r) => new URL(r.name).pathname === `/api/sessions/${sessionId}`)
                          .map((r) => (r as PerformanceResourceTiming).responseEnd)
                          .sort((a, b) => a - b)[0];
                        // The long-task observer reports on the next turn.
                        setTimeout(() => {
                          resolveSwitch({
                            highlightMs: at.highlight,
                            taskTextMs: at.taskText,
                            paintMs: at.paint,
                            fetchMs: detail === undefined ? 0 : Math.max(0, detail - clickedAt),
                            longestTaskMs: Math.max(0, ...longTasks),
                            domNodes: document.querySelectorAll('[role="tabpanel"] *').length,
                          });
                        });
                      };
                      channel.port2.postMessage(null);
                    }
                  }
                  if (at.paint === undefined) requestAnimationFrame(tick);
                };
                requestAnimationFrame(tick);
                setTimeout(() => rejectSwitch(new Error(`No paint of ${title}`)), 30_000);
              });
            },
            { title: target.title, marker: target.marker, sessionId: target.id },
          );
          const before = await counters();
          if (options.cpuProfileDir) {
            await cdp.send("Profiler.enable");
            await cdp.send("Profiler.start");
          }
          await row.click();
          const timing = (await page.evaluate(
            () => (window as unknown as { __longSwitch: Promise<unknown> }).__longSwitch,
          )) as Omit<
            LongSample,
            "taskCount" | "mode" | "scriptMs" | "styleMs" | "layoutMs" | "requestCount"
          >;
          const after = await counters();
          if (options.cpuProfileDir) {
            const { profile } = await cdp.send("Profiler.stop");
            mkdirSync(options.cpuProfileDir, { recursive: true });
            writeFileSync(
              join(
                options.cpuProfileDir,
                `${target.taskCount}-${mode}-${target.marker}.cpuprofile`,
              ),
              JSON.stringify(profile),
            );
          }
          const spent = (name: string) => round((after[name]! - before[name]!) * 1000);
          await page.waitForTimeout(350);
          samples.push({
            taskCount: target.taskCount,
            mode,
            ...timing,
            scriptMs: spent("ScriptDuration"),
            styleMs: spent("RecalcStyleDuration"),
            layoutMs: spent("LayoutDuration"),
            requestCount,
          });
          await context.close();
        }
      }
      log(`long sessions: round ${round_ + 1}/${options.rounds} done`);
    }
  } finally {
    await browser.close();
  }
  return samples;
}

function summarizeLong(samples: LongSample[]) {
  const out: Record<string, Record<string, Stats>> = {};
  for (const taskCount of new Set(samples.map((s) => s.taskCount))) {
    for (const mode of ["direct", "hovered"] as const) {
      const group = samples.filter((s) => s.taskCount === taskCount && s.mode === mode);
      const { taskCount: _t, mode: _m, ...fields } = group[0]!;
      out[`${taskCount} tasks, ${mode}`] = Object.fromEntries(
        Object.keys(fields).map((field) => [
          field,
          stats(group.map((s) => s[field as keyof typeof fields])),
        ]),
      );
    }
  }
  return out;
}

async function benchBrowser(
  apiUrl: string,
  apiKey: string,
  uiUrl: string,
  manifest: SeedManifest,
  explicitChromium?: string,
): Promise<{
  coldSamples: SwitchSample[];
  warmSamples: SwitchSample[];
}> {
  const executablePath = findChromium(explicitChromium);
  log(`launching chromium: ${executablePath ?? "(default)"}`);
  const browser = await chromium.launch({
    executablePath,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
    headless: true,
  });

  try {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const page = await context.newPage();

    await seedDashboardStorage(page, { apiUrl, apiKey, userId: manifest.userId });
    await page.addInitScript(() => {
      // Track main-thread Long Tasks (>50ms) and exact in-page click timestamps.
      const w = window as unknown as {
        __benchLongTasks: { start: number; duration: number }[];
        __benchLastClickAt: number;
        __benchPendingSwitch: Promise<{
          clickToPaintMs: number;
          apiWaitMs: number;
          renderMs: number;
        }> | null;
      };
      w.__benchLongTasks = [];
      w.__benchLastClickAt = 0;
      w.__benchPendingSwitch = null;
      document.addEventListener(
        "click",
        () => {
          w.__benchLastClickAt = performance.now();
        },
        { capture: true },
      );
      try {
        const obs = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            w.__benchLongTasks.push({ start: entry.startTime, duration: entry.duration });
          }
        });
        obs.observe({ type: "longtask", buffered: false });
      } catch {
        // ignore if longtask unsupported
      }
    });

    // Track API network requests with high-res timestamps.
    interface PendingReq {
      route: string;
      startMs: number;
    }
    const pending = new Map<unknown, PendingReq>();
    let recordingWindow: {
      requests: { route: string; status: number; ms: number }[];
    } | null = null;

    page.on("request", (req) => {
      const url = req.url();
      if (!url.startsWith(apiUrl)) return;
      const route = normalizeRoute(req.method(), url);
      pending.set(req, { route, startMs: performance.now() });
    });

    page.on("response", (res) => {
      const req = res.request();
      const info = pending.get(req);
      if (!info) return;
      pending.delete(req);
      if (recordingWindow) {
        recordingWindow.requests.push({
          route: info.route,
          status: res.status(),
          ms: round(performance.now() - info.startMs),
        });
      }
    });

    page.on("requestfailed", (req) => {
      const info = pending.get(req);
      if (!info) return;
      pending.delete(req);
      if (recordingWindow) {
        recordingWindow.requests.push({
          route: info.route,
          status: 0,
          ms: round(performance.now() - info.startMs),
        });
      }
    });

    page.on("pageerror", (err) => {
      log("pageerror:", err.message);
    });

    log(`navigating to ${uiUrl}/sessions`);
    await page.goto(`${uiUrl}/sessions`, { waitUntil: "domcontentloaded", timeout: 30_000 });

    // Wait for the v2 sidebar and first target session row to appear.
    const firstTarget = manifest.targets[manifest.targets.length - 1]!;
    await page.waitForSelector(`[role="treeitem"]`, { timeout: 30_000 });
    await page
      .locator(`[role="treeitem"]`, { hasText: firstTarget.title })
      .first()
      .waitFor({ state: "visible", timeout: 30_000 });

    // Wait a moment for initial sidebar queries to settle so measurements isolate switching.
    await page.waitForTimeout(800);

    // Expand Inbox beyond its initial 10 rows ("Show 10 more") so all 16 benchmark targets are visible.
    const showMore = page.locator(`[role="treeitem"]`, { hasText: /^Show \d+ more$/ }).first();
    if (await showMore.isVisible().catch(() => false)) {
      await showMore.click();
      await page.waitForTimeout(500);
    }

    // Top 12 targets in Inbox (newest first, alternating unread/read).
    // 12 cold + 24 warm switches (2 passes across the 12 open tabs) keeps the
    // combined p50 stably inside the warm cluster and p95 in the cold tail.
    const coldCount = Math.min(12, manifest.targets.length);
    const coldTargets = manifest.targets.slice(-coldCount).reverse();

    async function measureSwitch(
      kind: "cold" | "warm",
      target: TargetSessionInfo,
      trigger: () => Promise<void>,
    ): Promise<SwitchSample> {
      const win = { requests: [] as { route: string; status: number; ms: number }[] };
      recordingWindow = win;

      // Arm in-page click->paint watcher BEFORE clicking so there is zero CDP polling overhead
      // and click, API resource completion, and paint share the exact same performance.now() clock.
      await page.evaluate(
        ({ marker, sessionId, timeoutMs }) => {
          const w = window as unknown as {
            __benchLongTasks: unknown[];
            __benchLastClickAt: number;
            __benchPendingSwitch: Promise<{
              clickToPaintMs: number;
              apiWaitMs: number;
              renderMs: number;
            }>;
          };
          w.__benchLongTasks = [];
          w.__benchLastClickAt = 0;
          performance.clearResourceTimings();

          const isMarkerVisible = () => {
            const panel = document.querySelector('[role="tabpanel"]');
            if (!(panel instanceof HTMLElement)) return false;
            const hiddenSiblings = panel.querySelectorAll("[data-session-pane-hidden]");
            if (hiddenSiblings.length > 0) {
              const container = hiddenSiblings[0]?.parentElement;
              if (container) {
                for (const child of Array.from(container.children)) {
                  if (
                    child instanceof HTMLElement &&
                    !child.hasAttribute("data-session-pane-hidden") &&
                    child.getAttribute("aria-hidden") !== "true"
                  ) {
                    return child.innerText.includes(marker);
                  }
                }
                return false;
              }
            }
            return panel.innerText.includes(marker);
          };

          const startedAt = performance.now();
          w.__benchPendingSwitch = new Promise((resolveSwitch, rejectSwitch) => {
            const tick = () => {
              const clickedAt = w.__benchLastClickAt;
              if (clickedAt > 0 && isMarkerVisible()) {
                // One extra rAF guarantees paint has committed after the DOM mutation.
                requestAnimationFrame(() => {
                  const paintedAt = performance.now();
                  const clickToPaintMs = Math.max(0, paintedAt - clickedAt);
                  const resources = performance.getEntriesByType(
                    "resource",
                  ) as PerformanceResourceTiming[];
                  let dataReadyAt = clickedAt;
                  for (const r of resources) {
                    if (
                      r.responseEnd >= clickedAt &&
                      r.responseEnd <= paintedAt &&
                      r.name.includes(`/api/sessions/${sessionId}`) &&
                      !r.name.includes("/shares") &&
                      !r.name.includes("/read")
                    ) {
                      if (r.responseEnd > dataReadyAt) dataReadyAt = r.responseEnd;
                    }
                  }
                  const apiWaitMs = Math.max(0, dataReadyAt - clickedAt);
                  const renderMs = Math.max(0, paintedAt - dataReadyAt);
                  resolveSwitch({ clickToPaintMs, apiWaitMs, renderMs });
                });
                return;
              }
              if (performance.now() - startedAt > timeoutMs) {
                rejectSwitch(new Error(`Timed out waiting for marker ${marker}`));
                return;
              }
              requestAnimationFrame(tick);
            };
            requestAnimationFrame(tick);
          });
        },
        { marker: target.marker, sessionId: target.id, timeoutMs: 30_000 },
      );

      const t0 = performance.now();
      await trigger();
      const timing = await page.evaluate(
        () =>
          (
            window as unknown as {
              __benchPendingSwitch: Promise<{
                clickToPaintMs: number;
                apiWaitMs: number;
                renderMs: number;
              }>;
            }
          ).__benchPendingSwitch,
      );
      const wallMs = round(performance.now() - t0);

      // Allow trailing/N+1 requests fired by the newly mounted timeline to complete so we count them accurately.
      await page.waitForTimeout(350);
      recordingWindow = null;

      const longTaskMs = await page.evaluate(() => {
        const arr = (window as unknown as { __benchLongTasks: { duration: number }[] })
          .__benchLongTasks;
        return arr.reduce((sum, item) => sum + item.duration, 0);
      });

      const requestsByRoute: Record<string, number> = {};
      for (const req of win.requests) {
        requestsByRoute[req.route] = (requestsByRoute[req.route] ?? 0) + 1;
      }

      return {
        kind,
        sessionId: target.id,
        title: target.title,
        taskCount: target.taskCount,
        initialReadState: target.initialReadState,
        clickToPaintMs: round(timing.clickToPaintMs),
        apiWaitMs: round(timing.apiWaitMs),
        renderMs: round(timing.renderMs),
        wallMs,
        longTaskMs: round(longTaskMs),
        requestCount: win.requests.length,
        requestsByRoute,
        apiLatenciesMs: win.requests,
      };
    }

    // Scenario 1: Cold sidebar switches (click each target in sidebar for the first time).
    const coldSamples: SwitchSample[] = [];
    for (const target of coldTargets) {
      const row = page.locator(`[role="treeitem"]`, { hasText: target.title }).first();
      await row.scrollIntoViewIfNeeded();
      const sample = await measureSwitch("cold", target, () => row.click());
      coldSamples.push(sample);
      log(
        `cold  ${target.title} (${target.taskCount} tasks, ${target.initialReadState}): switch=${sample.clickToPaintMs}ms api=${sample.apiWaitMs}ms render=${sample.renderMs}ms reqs=${sample.requestCount}`,
      );
    }

    // Scenario 2: Warm tab switches across the 12 open tabs (2 full passes = 24 switches)
    // after >2.5s (past default 2s staleTime, matching realistic tab switching).
    const warmPool = coldTargets.slice(0, Math.min(12, coldTargets.length));
    await page.waitForTimeout(2500);
    const warmSamples: SwitchSample[] = [];
    const warmTotal = warmPool.length * 2;
    for (let i = 0; i < warmTotal; i++) {
      const target = warmPool[i % warmPool.length]!;
      const tab = page.locator(`[role="tab"]`, { hasText: target.title }).first();
      const sample = await measureSwitch("warm", target, () => tab.click());
      warmSamples.push(sample);
      if (i < 5 || i === warmTotal - 1) {
        log(
          `warm  ${target.title} (${target.taskCount} tasks): switch=${sample.clickToPaintMs}ms api=${sample.apiWaitMs}ms render=${sample.renderMs}ms reqs=${sample.requestCount}`,
        );
      }
    }

    return { coldSamples, warmSamples };
  } finally {
    await browser.close();
  }
}

function summarizeBrowser(samples: SwitchSample[]) {
  const allApiMs = samples.flatMap((s) => s.apiLatenciesMs.map((r) => r.ms));
  const detailApiMs = samples.flatMap((s) =>
    s.apiLatenciesMs.filter((r) => r.route === "GET /api/sessions/:id").map((r) => r.ms),
  );
  const routeTotals: Record<string, number> = {};
  const routeLatencies: Record<string, number[]> = {};
  for (const s of samples) {
    for (const r of s.apiLatenciesMs) {
      routeTotals[r.route] = (routeTotals[r.route] ?? 0) + 1;
      let list = routeLatencies[r.route];
      if (!list) {
        list = [];
        routeLatencies[r.route] = list;
      }
      list.push(r.ms);
    }
  }
  const perRouteStats: Record<string, Stats> = {};
  for (const [route, list] of Object.entries(routeLatencies)) {
    perRouteStats[route] = stats(list);
  }
  return {
    switches: samples.length,
    clickToPaintMs: stats(samples.map((s) => s.clickToPaintMs)),
    apiWaitMs: stats(samples.map((s) => s.apiWaitMs)),
    renderOnlyMs: stats(samples.map((s) => s.renderMs)),
    wallMs: stats(samples.map((s) => s.wallMs)),
    longTaskMs: stats(samples.map((s) => s.longTaskMs)),
    requestsPerSwitch: stats(samples.map((s) => s.requestCount)),
    allSwitchApiMs: stats(allApiMs),
    sessionDetailApiMs: stats(detailApiMs),
    routeTotals,
    perRouteStats,
  };
}

async function main(args: BenchArgs) {
  const backend = resolveBackend(args);
  const repoDir = args["repo-dir"] ? resolve(args["repo-dir"]) : defaultRepoRoot;
  label = args.label ?? backend;

  const stamp = `${Date.now()}-${randomBytes(3).toString("hex")}`;
  const tmpDir = `/tmp/bench-session-switch-${backend}-${stamp}`;
  mkdirSync(tmpDir, { recursive: true });

  let ephemeralPg: EphemeralPostgres | null = null;
  let localApi: { url: string; stop: () => Promise<void> } | null = null;
  let localUi: { url: string; stop: () => void } | null = null;

  const cleanup = async () => {
    if (localUi) {
      localUi.stop();
      localUi = null;
    }
    if (localApi) {
      await localApi.stop();
      localApi = null;
    }
    if (ephemeralPg) {
      await ephemeralPg.stop();
      ephemeralPg = null;
    }
    if (!args["keep-tmp"]) {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  };

  const onSignal = () => {
    void cleanup().finally(() => process.exit(130));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    // 1. Create and seed the bench's own database: never one that existed before this run.
    const manifestPath = join(tmpDir, "manifest.json");
    let sqlitePath: string | undefined;
    let postgresUrl: string | undefined;
    if (backend === "sqlite") {
      sqlitePath = join(tmpDir, "bench.sqlite");
      await runCmd(
        [
          "bun",
          "--no-env-file",
          seedScriptPath,
          "--sqlite",
          sqlitePath,
          "--roots",
          args.roots,
          "--manifest",
          manifestPath,
        ],
        { cwd: defaultRepoRoot, env: buildSeedEnv() },
      );
    } else {
      ephemeralPg = await startEphemeralPostgres(tmpDir);
      postgresUrl = ephemeralPg.url;
      await runCmd(
        [
          "bun",
          "--no-env-file",
          seedScriptPath,
          "--postgres-env",
          "--roots",
          args.roots,
          "--manifest",
          manifestPath,
        ],
        {
          cwd: defaultRepoRoot,
          env: buildSeedEnv({ BENCH_POSTGRES_URL: postgresUrl }),
          redact: [postgresUrl],
        },
      );
    }

    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as SeedManifest;

    // 2. Start UI first (so its origin is known for CORS), then the API on the bench database.
    let uiUrl = args["ui-url"]?.replace(/\/+$/, "");
    if (!uiUrl) {
      localUi = await startLocalUi({ repoDir, forceBuild: Boolean(args["build-ui"]) });
      uiUrl = localUi.url;
    }

    const apiKey = "bench-key";
    localApi = await startLocalApi({
      repoDir,
      tmpDir,
      apiKey,
      uiOrigin: new URL(uiUrl).origin,
      sqlitePath,
      postgresUrl,
    });
    const apiUrl = localApi.url;

    // 3. Direct API microbench + real-browser Playwright switch bench.
    log(
      `running API microbench against ${apiUrl} (${manifest.backend}, ${manifest.counts.sessions} sessions)`,
    );
    const apiBench = await benchApiEndpoints(apiUrl, apiKey, manifest);

    log(`running Playwright switch bench against ${uiUrl}`);
    const { coldSamples, warmSamples } = args["long-only"]
      ? { coldSamples: [], warmSamples: [] }
      : await benchBrowser(apiUrl, apiKey, uiUrl, manifest, args.chromium);

    log("running the long-session case (30 and 90 tasks)");
    const longSamples = await benchLongSessions(apiUrl, apiKey, uiUrl, manifest, {
      rounds: Number(args["long-rounds"]),
      cpuSlowdown: Number(args["cpu-slowdown"]),
      cpuProfileDir: args["cpu-profile"],
      chromium: args.chromium,
    });
    const longSummary = summarizeLong(longSamples);

    const allSamples = [...coldSamples, ...warmSamples];
    const allSummary = summarizeBrowser(allSamples);
    const coldSummary = summarizeBrowser(coldSamples);
    const warmSummary = summarizeBrowser(warmSamples);

    const line = {
      backend: manifest.backend,
      sessions: manifest.counts.sessions,
      switchP50Ms: allSummary.clickToPaintMs.p50,
      switchP95Ms: allSummary.clickToPaintMs.p95,
      apiP95Ms: apiBench.sessionSwitchApi.p95,
      renderP95Ms: allSummary.renderOnlyMs.p95,
      long: Object.fromEntries(
        Object.entries(longSummary).map(([key, s]) => [
          key,
          Object.fromEntries(
            (["highlightMs", "taskTextMs", "paintMs", "requestCount"] as const).map((field) => [
              field,
              [s[field]!.p50, s[field]!.p95],
            ]),
          ),
        ]),
      ),
    };

    if (args.out) {
      const detailed = {
        label,
        summary: line,
        seed: manifest.counts,
        apiDirect: apiBench,
        browserAllSwitch: allSummary,
        browserColdSwitch: coldSummary,
        browserWarmSwitch: warmSummary,
        browserLongSwitch: longSummary,
        longSamples,
        coldSamples: coldSamples.map(({ apiLatenciesMs: _a, ...rest }) => rest),
        warmSamples: warmSamples.map(({ apiLatenciesMs: _a, ...rest }) => rest),
      };
      writeFileSync(args.out, `${JSON.stringify(detailed, null, 2)}\n`);
      log(`wrote detailed results to ${args.out}`);
    }

    // Single JSON line on stdout for goal/CI parsing.
    process.stdout.write(`${JSON.stringify(line)}\n`);
  } finally {
    await cleanup();
  }
}

if (import.meta.main) {
  const args = parseBenchArgs();
  main(args).catch((err) => {
    const raw = err instanceof Error ? err.message : String(err);
    console.error(redactConnectionStrings(raw));
    process.exit(1);
  });
}
