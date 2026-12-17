#!/usr/bin/env bun
/**
 * End-to-end session-switch profiler & benchmark (API + real-browser Playwright).
 *
 * Measures:
 *   1. Direct API latency (p50/p95) of every endpoint hit during a session switch.
 *   2. Real-browser Playwright session switches (cold sidebar open + warm tab switch):
 *      - time-to-render (click -> painted session marker after requestAnimationFrame)
 *      - HTTP requests fired per switch (count + route breakdown + p50/p95 latency)
 *      - main-thread long-task duration per switch
 *
 * Usage:
 *   bun scripts/bench-session-switch.ts \
 *     --api-url http://127.0.0.1:4101 \
 *     --api-key bench-key \
 *     --ui-url http://127.0.0.1:4102 \
 *     --manifest /tmp/bench-manifest.json \
 *     --out /tmp/bench-result.json
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";
import type { TargetSessionInfo } from "./bench-session-switch-seed";

interface SeedManifest {
  backend: "sqlite" | "postgres";
  seedMs: number;
  userId: string;
  counts: {
    sessions: number;
    tasks: number;
    costs: number;
    inboxStates: number;
    shares: number;
    steering: number;
    citations: number;
    attachments: number;
  };
  targets: TargetSessionInfo[];
}

interface Stats {
  count: number;
  p50: number;
  p95: number;
  mean: number;
  max: number;
}

interface SwitchSample {
  kind: "cold" | "warm";
  sessionId: string;
  title: string;
  taskCount: number;
  initialReadState: "read" | "unread";
  renderMs: number;
  clickToPaintMs: number;
  longTaskMs: number;
  requestCount: number;
  requestsByRoute: Record<string, number>;
  apiLatenciesMs: { route: string; status: number; ms: number }[];
}

const { values: args } = parseArgs({
  options: {
    "api-url": { type: "string" },
    "api-key": { type: "string" },
    "ui-url": { type: "string" },
    manifest: { type: "string" },
    chromium: { type: "string" },
    label: { type: "string", default: "run" },
    out: { type: "string" },
  },
});

if (!args["api-url"] || !args["api-key"] || !args["ui-url"] || !args.manifest) {
  console.error("Required: --api-url, --api-key, --ui-url, --manifest");
  process.exit(1);
}

const apiUrl = args["api-url"].replace(/\/+$/, "");
const apiKey = args["api-key"];
const uiUrl = args["ui-url"].replace(/\/+$/, "");
const manifest = JSON.parse(readFileSync(args.manifest, "utf8")) as SeedManifest;

const log = (...parts: unknown[]) => console.error(`[bench:${args.label}]`, ...parts);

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

function findChromium(): string | undefined {
  if (args.chromium) return args.chromium;
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  const base = "/opt/playwright";
  if (existsSync(base)) {
    for (const entry of readdirSync(base).sort().reverse()) {
      const candidate = `${base}/${entry}/chrome-linux64/chrome`;
      if (existsSync(candidate)) return candidate;
      const candidate2 = `${base}/${entry}/chrome-linux/chrome`;
      if (existsSync(candidate2)) return candidate2;
    }
  }
  return undefined;
}

function normalizeRoute(method: string, urlStr: string): string {
  const u = new URL(urlStr);
  const p = u.pathname
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ":id")
    .replace(/\/benchuser\d+/g, "/:userId");
  return `${method} ${p}`;
}

async function benchApiEndpoints() {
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
  };
}

async function benchBrowser(): Promise<{
  coldSamples: SwitchSample[];
  warmSamples: SwitchSample[];
}> {
  const executablePath = findChromium();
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

    // Seed dashboard auth + Sessions v2 preferences before page load.
    await page.addInitScript(
      ({ apiUrl, apiKey, userId }) => {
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

        // Track main-thread Long Tasks (>50ms) and exact in-page click timestamps.
        (
          window as unknown as {
            __benchLongTasks: { start: number; duration: number }[];
            __benchLastClickAt: number;
          }
        ).__benchLongTasks = [];
        (window as unknown as { __benchLastClickAt: number }).__benchLastClickAt = 0;
        document.addEventListener(
          "click",
          () => {
            (window as unknown as { __benchLastClickAt: number }).__benchLastClickAt =
              performance.now();
          },
          { capture: true },
        );
        try {
          const obs = new PerformanceObserver((list) => {
            const arr = (
              window as unknown as { __benchLongTasks: { start: number; duration: number }[] }
            ).__benchLongTasks;
            for (const entry of list.getEntries()) {
              arr.push({ start: entry.startTime, duration: entry.duration });
            }
          });
          obs.observe({ type: "longtask", buffered: false });
        } catch {
          // ignore if longtask unsupported
        }
      },
      { apiUrl, apiKey, userId: manifest.userId },
    );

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

    // Top 16 targets in Inbox (newest first: indices 23 down to 8, alternating unread/read).
    const coldTargets = manifest.targets.slice(8, 24).reverse();

    async function measureSwitch(
      kind: "cold" | "warm",
      target: TargetSessionInfo,
      trigger: () => Promise<void>,
    ): Promise<SwitchSample> {
      const win = { requests: [] as { route: string; status: number; ms: number }[] };
      recordingWindow = win;
      await page.evaluate(() => {
        (window as unknown as { __benchLongTasks: unknown[] }).__benchLongTasks = [];
      });

      const t0 = performance.now();
      await trigger();

      // Wait until the switched session's marker text is VISIBLY rendered in the active tabpanel.
      // Use `innerText` (which excludes `display: none` / `[hidden]` nodes) so kept-alive
      // background panes can never trigger a false-positive match.
      await page.waitForFunction(
        (marker) => {
          const panel = document.querySelector('[role="tabpanel"]');
          if (!(panel instanceof HTMLElement)) return false;
          return panel.innerText.includes(marker);
        },
        target.marker,
        { timeout: 30_000, polling: "raf" },
      );
      // One extra rAF guarantees paint has committed after the DOM mutation.
      const clickToPaintMs = await page.evaluate(
        () =>
          new Promise<number>((resolve) =>
            requestAnimationFrame(() => {
              const clickedAt = (window as unknown as { __benchLastClickAt: number })
                .__benchLastClickAt;
              resolve(clickedAt > 0 ? performance.now() - clickedAt : 0);
            }),
          ),
      );
      const renderMs = round(performance.now() - t0);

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
        renderMs,
        clickToPaintMs: round(clickToPaintMs),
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
        `cold  ${target.title} (${target.taskCount} tasks, ${target.initialReadState}): render=${sample.renderMs}ms longTasks=${sample.longTaskMs}ms reqs=${sample.requestCount}`,
      );
    }

    // Scenario 2: Warm tab switches across 12 open tabs after >2.5s (past default 2s staleTime,
    // matching realistic user behavior where you read a tab for a few seconds then switch back).
    const warmPool = coldTargets.slice(0, 12);
    await page.waitForTimeout(2500);
    const warmSamples: SwitchSample[] = [];
    for (let i = 0; i < 20; i++) {
      const target = warmPool[i % warmPool.length]!;
      const tab = page.locator(`[role="tab"]`, { hasText: target.title }).first();
      const sample = await measureSwitch("warm", target, () => tab.click());
      warmSamples.push(sample);
      if (i < 5 || i === 19) {
        log(
          `warm  ${target.title} (${target.taskCount} tasks): render=${sample.renderMs}ms longTasks=${sample.longTaskMs}ms reqs=${sample.requestCount}`,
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
    timeToRenderMs: stats(samples.map((s) => s.renderMs)),
    clickToPaintMs: stats(samples.map((s) => s.clickToPaintMs)),
    longTaskMs: stats(samples.map((s) => s.longTaskMs)),
    requestsPerSwitch: stats(samples.map((s) => s.requestCount)),
    allSwitchApiMs: stats(allApiMs),
    sessionDetailApiMs: stats(detailApiMs),
    routeTotals,
    perRouteStats,
  };
}

async function main() {
  log(
    `starting API microbench against ${apiUrl} (${manifest.backend}, ${manifest.counts.sessions} sessions)`,
  );
  const apiBench = await benchApiEndpoints();
  log("API microbench:", JSON.stringify(apiBench, null, 2));

  log(`starting Playwright browser bench against ${uiUrl}`);
  const { coldSamples, warmSamples } = await benchBrowser();

  const result = {
    label: args.label,
    backend: manifest.backend,
    seed: manifest.counts,
    apiDirect: apiBench,
    browserColdSwitch: summarizeBrowser(coldSamples),
    browserWarmSwitch: summarizeBrowser(warmSamples),
    coldSamples: coldSamples.map(({ apiLatenciesMs: _a, ...rest }) => rest),
    warmSamples: warmSamples.map(({ apiLatenciesMs: _a, ...rest }) => rest),
  };

  const json = `${JSON.stringify(result, null, 2)}\n`;
  if (args.out) {
    writeFileSync(args.out, json);
    log(`wrote results to ${args.out}`);
  } else {
    process.stdout.write(json);
  }
}

await main();
