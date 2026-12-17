import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { basename } from "node:path";
import {
  createMigratedPostgresDatabase,
  createPostgresDatabase,
  type DbFixture,
  type DbTarget,
  dropPostgresDatabase,
  type Engine,
  loadDbFixture,
  openReadOnlyDb,
  preparePostgresQueryReader,
  type ReadOnlyDb,
  restorePostgresFixture,
  restoreSqliteFixture,
  type SqlQuery,
  seedOfflineDb,
} from "./db";

export const repoRoot = `${import.meta.dir}/../..`;

/**
 * Every capability the API knows. Mirrors ALL_CAPABILITIES in src/server.ts (the
 * black-box runner cannot import it). An unknown name is harmless: it never matches,
 * and the register response filters it out.
 */
export const ALL_CAPABILITIES = [
  "core",
  "task-pool",
  "scripts",
  "config",
  "prompt-templates",
  "mcp",
  "profiles",
  "scheduling",
  "memory",
  "workflows",
  "pages",
  "metrics",
  "kv",
  "slack",
  "tracker",
  "skills",
  "messaging",
  "repo",
  "agentmail",
  "kapso",
  "swarm-x",
  "primitives",
] as const;

export type Sut = {
  port: number;
  baseUrl: string;
  apiKey: string;
  /** SQLite file (default engine). Unused on Postgres, where `databaseUrl` holds the data. */
  dbPath: string;
  engine: Engine;
  /** `--engine postgres`: the per-boot database (decision D1 selects Postgres from it). */
  databaseUrl?: string;
  logPath: string;
  logPaths: string[];
  tempPaths: string[];
  process: Bun.Subprocess<"ignore", "pipe", "pipe">;
  flushLog: () => void;
  drains: Promise<void>;
  env: Record<string, string>;
  /** `--coverage`: each API process writes `<dir>/<stamp>-<n>/lcov.info`. */
  coverageDir?: string;
  startupError?: string;
};

export function minimalEnv(): Record<string, string> {
  const result: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "TMPDIR", "USER", "SHELL", "LANG"]) {
    const value = process.env[key];
    if (value) result[key] = value;
  }
  return result;
}

// Ports bound some time after they are picked: the SUT's own API port (seconds of boot) and
// stand-ins the SUT's env names up front (minutes). A kernel-picked port sits in the
// ephemeral range, where any later `listen(0)` in the runner, or in a parallel test file,
// can take it first. For the API port that is silent: /health then hits the other server,
// and every request lands on it. Below the range (Linux starts at 32768, macOS at 49152)
// only an explicit bind can.
// shortcut: probes loopback only, so two runs sharing a host can still race; upgrade to a lock.
const reserved = new Set<number>();
export async function reservedPort(): Promise<number> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const port = 20_000 + Math.floor(Math.random() * 10_000);
    if (reserved.has(port)) continue;
    const free = await new Promise<boolean>((resolve) => {
      const server = createServer();
      server.once("error", () => resolve(false));
      server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
    });
    if (free) {
      reserved.add(port);
      return port;
    }
  }
  throw new Error("Failed to find a free reserved TCP port in 20000-29999");
}

function drain(stream: ReadableStream<Uint8Array>, writer: Bun.FileSink) {
  return (async () => {
    for await (const chunk of stream) writer.write(chunk);
  })();
}

// Every process that opens the same SQLite WAL must use the same library on macOS.
export const sqlitePreload =
  process.platform === "darwin" ? [`--preload=${repoRoot}/scripts/test-sqlite.ts`] : [];

/** One lcov directory and bunfig per API process, so a restart never overwrites a boot's lcov. */
async function coverageCommand(sut: Sut) {
  if (!sut.coverageDir) return ["run", ...sqlitePreload, "src/http.ts"];
  const name = `${basename(sut.logPaths[0]!, ".log")}-${sut.logPaths.length}`;
  const configPath = `/tmp/${name}.toml`;
  sut.tempPaths.push(configPath);
  // Its own bunfig: the repo one preloads the unit-test setup, which opens a test DB.
  await Bun.write(
    configPath,
    [
      "[test]",
      "coverage = true",
      'coverageReporter = ["lcov"]',
      `coverageDir = ${JSON.stringify(`${sut.coverageDir}/${name}`)}`,
      'coveragePathIgnorePatterns = ["scripts/**", "node_modules/**"]',
      "",
    ].join("\n"),
  );
  return [`--config=${configPath}`, "test", ...sqlitePreload, "./scripts/e2e/coverage-sut.ts"];
}

function spawnSutProcess(logPath: string, env: Record<string, string>, command: string[]) {
  const writer = Bun.file(logPath).writer();
  // --no-orphans: the SUT env is built from scratch, so the flag cannot be inherited.
  // A runner that is SIGKILLed never reaches stopSut; the server then exits on its own.
  const child = Bun.spawn(["bun", "--no-env-file", "--no-orphans", ...command], {
    cwd: repoRoot,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const drains = Promise.all([drain(child.stdout, writer), drain(child.stderr, writer)])
    .then(() => undefined)
    .finally(() => writer.end());
  return { child, drains, flushLog: () => writer.flush() };
}

/** Start the API process for `sut` and wait for /health. */
async function launch(
  sut: Sut,
  keep: boolean,
  extraEnv: Record<string, string> = {},
  retainFailure = false,
): Promise<void> {
  const spawned = spawnSutProcess(
    sut.logPath,
    { ...sut.env, ...extraEnv },
    await coverageCommand(sut),
  );
  sut.process = spawned.child;
  sut.flushLog = spawned.flushLog;
  sut.drains = spawned.drains;
  if (!sut.coverageDir) return waitForHealth(sut, keep, retainFailure);
  try {
    // keep: a failed coverage boot must not delete the state the plain boot reuses.
    await waitForHealth(sut, keep, true);
  } catch (error) {
    // Coverage never fails the run: this process boots plain, and the report says so.
    const reason = (error instanceof Error ? error.message : String(error)).split("\n")[0];
    console.warn(`--coverage: API did not boot under bun test (${reason}); booting it plain`);
    await Bun.write(`${sut.coverageDir}/${basename(sut.logPath)}.plain`, `${reason}\n`).catch(
      () => {},
    );
    sut.coverageDir = undefined;
    sut.logPath = `${sut.logPaths[0]}.plain-${sut.logPaths.length}`;
    sut.logPaths.push(sut.logPath);
    await launch(sut, keep, extraEnv, retainFailure);
  }
}

async function waitForHealth(sut: Sut, keep: boolean, retainFailure = false): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (sut.process.exitCode !== null) break;
    try {
      const response = await fetch(`${sut.baseUrl}/health`);
      if (response.status === 200) return;
    } catch {}
    await Bun.sleep(250);
  }
  sut.flushLog();
  const tail = await tailLog(sut.logPath, 40);
  sut.process.kill("SIGKILL");
  await sut.process.exited.catch(() => {});
  await sut.drains.catch(() => {});
  if (keep) {
    console.log(`KEEP db: ${keptDb(sut)}`);
    for (const path of sut.logPaths) console.log(`KEEP API log: ${path}`);
    for (const path of sut.tempPaths) console.log(`KEEP temp: ${path}`);
  } else if (!retainFailure) {
    await deleteSutState(sut);
  }
  throw new Error(`API server did not become healthy within 60 seconds\n${tail}`);
}

export async function stopSutProcess(sut: Sut): Promise<void> {
  if (sut.process.exitCode === null) {
    sut.process.kill("SIGTERM");
    // Under --coverage, Bun writes lcov for every loaded file after the API exits. A cleared
    // timer, not Bun.sleep: a pending sleep keeps the runner alive after its last line.
    let timer: Timer | undefined;
    const grace = new Promise((done) => {
      timer = setTimeout(done, sut.coverageDir ? 60_000 : 5_000);
    });
    await Promise.race([sut.process.exited, grace]);
    clearTimeout(timer);
  }
  if (sut.process.exitCode === null) {
    sut.process.kill("SIGKILL");
    await sut.process.exited.catch(() => {});
  }
  await sut.drains.catch(() => {});
}

/** Where the assertion handle (ctx.db) reads this SUT's data. */
export function sutDbTarget(sut: Sut): DbTarget {
  return sut.databaseUrl
    ? { engine: "postgres", url: sut.databaseUrl }
    : { engine: "sqlite", path: sut.dbPath };
}

function keptDb(sut: Sut): string {
  return sut.databaseUrl ? new URL(sut.databaseUrl).pathname.slice(1) : sut.dbPath;
}

async function deleteSutState(sut: Sut): Promise<void> {
  if (sut.databaseUrl) await dropPostgresDatabase(sut.databaseUrl).catch(() => {});
  for (const path of [sut.dbPath, `${sut.dbPath}-wal`, `${sut.dbPath}-shm`, ...sut.logPaths]) {
    await Bun.file(path)
      .delete()
      .catch(() => {});
  }
  for (const path of sut.tempPaths) await Bun.$`rm -rf ${path}`.quiet().catch(() => {});
}

export async function tailLog(path: string, lines: number): Promise<string> {
  const text = await Bun.file(path)
    .text()
    .catch(() => "");
  return text.split("\n").slice(-lines).join("\n");
}

export async function startSut(
  keep: boolean,
  slackEnv: Record<string, string>,
  extraEnv: Record<string, string> = {},
  coverageDir?: string,
  engine: Engine = "sqlite",
  /** Runs after the SUT state paths exist and before the API process starts. */
  prepare?: (sut: Sut) => Promise<void>,
  /**
   * Postgres only. `migrated` clones a template that holds the migration chain.
   * `empty` makes a database with no tables, for a `prepare` that needs one (db-copy).
   */
  postgresDatabase: "migrated" | "empty" = "migrated",
  boot: { allowFailure?: boolean } = {},
): Promise<Sut> {
  const stamp = `${Date.now()}-${randomBytes(4).toString("hex")}`;
  const port = await reservedPort();
  // The Codex device-login base is an env-only, loopback-only key, so the stand-in's port
  // is fixed at boot and the scenario binds its stub there (ctx.sutEnv).
  const codexDevicePort = await reservedPort();
  const chatSdkPort = await reservedPort();
  // Chat SDK Slack posts to a mock bound here by the scenario (slack-http.ts).
  const chatSdkSlackPort = await reservedPort();
  // Chat SDK Rocket.Chat posts to a mock bound here by platform-chat-sdk-rocketchat.
  const chatSdkRocketchatPort = await reservedPort();
  const apiKey = randomBytes(16).toString("hex");
  const dbPath = `/tmp/e2e-${stamp}.sqlite`;
  const databaseUrl =
    engine !== "postgres"
      ? undefined
      : postgresDatabase === "empty"
        ? await createPostgresDatabase(stamp)
        : await createMigratedPostgresDatabase(stamp);
  const logPath = `/tmp/e2e-api-${stamp}.log`;
  const fsDir = `/tmp/e2e-fs-${stamp}`;
  const secretsDir = `/tmp/e2e-secrets-${stamp}`;
  // The SUT writes home-relative files (skill filesystem sync into ~/.claude/skills
  // and friends). A per-run HOME keeps those off the developer's real home.
  const homeDir = `/tmp/e2e-home-${stamp}`;
  const secretsPath = `${secretsDir}/key`;
  await Bun.$`mkdir -p ${fsDir} ${secretsDir} ${homeDir}`.quiet();
  await Bun.write(secretsPath, randomBytes(32).toString("base64"));

  const env = {
    ...minimalEnv(),
    HOME: homeDir,
    SWARM_WORKSPACE_DIR: `${homeDir}/workspace`,
    PORT: String(port),
    API_KEY: apiKey,
    AGENT_SWARM_API_KEY: apiKey,
    DATABASE_PATH: dbPath,
    ...(databaseUrl ? { DATABASE_URL: databaseUrl } : {}),
    // test, not development: the Slack socket-mode guard refuses to connect
    // under development, and every run drives Slack through the mock.
    NODE_ENV: "test",
    // Contract fixtures use legacy agent registration without runtime identities.
    MULTI_RUNTIME_ENABLED: "false",
    // Fixtures complete with bare "done" outputs; the citation scenarios turn verifications on.
    CITATION_VERIFIES_ENABLED: "false",
    // Legacy Slack scenarios pin their renderer; v2 scenarios opt in via config.
    SLACK_RENDER_V2: "false",
    SLACK_THREAD_STEERING: "off",
    // 1 s Slack watcher tick, not the 10 s default: Slack scenarios wait on it, and the
    // full run drops from about 505 s to 340 s. `--sut-env` can still set it back.
    SLACK_TASK_WATCHER_INTERVAL_MS: "1000",
    // Background boot triage at T+90s must not steal a scenario's next poll.
    HEARTBEAT_CHECKLIST_DISABLE: "true",
    // Every tool group registers, so the MCP coverage denominator is the whole surface.
    CAPABILITIES: ALL_CAPABILITIES.join(","),
    CHAT_SDK_ENABLED: "true",
    // Short buffer: a chat mention becomes a task in half a second, not ten.
    CHAT_SDK_BUFFER_MS: "500",
    CHAT_SDK_ADAPTERS: "{}",
    CHAT_SDK_API_URL_OVERRIDES: JSON.stringify({
      telegram: `http://127.0.0.1:${chatSdkPort}`,
      slack: `http://127.0.0.1:${chatSdkSlackPort}/api/`,
      rocketchat: `http://127.0.0.1:${chatSdkRocketchatPort}`,
    }),
    AGENT_FS_LOCAL_DIR: fsDir,
    SECRETS_ENCRYPTION_KEY_FILE: secretsPath,
    ...slackEnv,
    OAUTH_KEEPALIVE_DISABLE: "true",
    // MCP OAuth discovery refuses private hosts by default; scenarios run a loopback authorization server.
    MCP_OAUTH_ALLOW_PRIVATE_HOSTS: "true",
    // The mcp-user-events scenario's webhook receiver listens on http://127.0.0.1.
    MCP_USER_EVENTS_ALLOW_PRIVATE_CALLBACKS: "true",
    // mcp-user-code-mode watches a user run's token expire; 5 s outlasts a fast run's own calls.
    SCRIPT_RUN_USER_TOKEN_TTL_MS: "5000",
    CODEX_OAUTH_DEVICE_BASE_URL: `http://127.0.0.1:${codexDevicePort}`,
    GITHUB_DISABLE: "true",
    GITHUB_WEBHOOK_SECRET: "",
    LINEAR_DISABLE: "true",
    JIRA_DISABLE: "true",
    AGENTMAIL_DISABLE: "true",
    AGENTMAIL_API_KEY: "",
    ANONYMIZED_TELEMETRY: "false",
    ...extraEnv,
  };
  const sut: Sut = {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    apiKey,
    dbPath,
    engine,
    databaseUrl,
    logPath,
    logPaths: [logPath],
    tempPaths: [fsDir, secretsDir, homeDir],
    env,
    coverageDir,
    // Placeholders: launch() sets the process, its log flush and drains.
    process: undefined as unknown as Sut["process"],
    flushLog: () => {},
    drains: Promise.resolve(),
  };
  try {
    await prepare?.(sut);
    // Restore must finish before the reader prepares the migration chain.
    if (databaseUrl) {
      const databaseQueryUrl = await preparePostgresQueryReader(
        databaseUrl,
        sut.env.E2E_POSTGRES_SEED_SQL,
      );
      sut.env = { ...sut.env, DATABASE_QUERY_URL: databaseQueryUrl };
    }
  } catch (error) {
    await deleteSutState(sut);
    throw error;
  }
  try {
    await launch(sut, keep, {}, boot.allowFailure);
  } catch (error) {
    if (!boot.allowFailure) throw error;
    sut.startupError = error instanceof Error ? error.message : String(error);
  }
  return sut;
}

export type FixtureBootOptions = {
  /** Inspect the restored target engine before migrations or candidate startup. */
  beforeStart?: (db: ReadOnlyDb, meta: Record<string, unknown>) => void | Promise<void>;
  allowBootFailure?: boolean;
  /** Add historical evidence while the target remains offline. */
  offline?: (meta: Record<string, unknown>) => SqlQuery[];
};

/**
 * Boot a second, independent SUT on a database fixture (for example the database file a
 * base commit made). SQLite restores the dump into the SUT's file. A native Postgres
 * dump restores directly before migrations and startup. Otherwise, an API of this build starts on SQLite (it
 * applies the newer migrations) and stops, then `agent-swarm db-copy` (decision D11)
 * copies the file into the SUT's new database, and the SUT boots on the copy with the
 * same encryption key.
 */
export async function startFixtureSut(
  keep: boolean,
  source: string | DbFixture,
  extraEnv: Record<string, string>,
  engine: Engine,
  options: FixtureBootOptions = {},
): Promise<{ sut: Sut; fixture: DbFixture }> {
  // An empty fixture runs the target engine's own migrations on its first boot.
  let fixture: DbFixture =
    source === "empty"
      ? { name: source, file: new Uint8Array(), meta: {} }
      : typeof source === "string"
        ? await loadDbFixture(source)
        : source;
  const inspect = async (prepared: Sut) => {
    if (options.offline) await seedOfflineDb(sutDbTarget(prepared), options.offline(fixture.meta));
    const db = openReadOnlyDb(sutDbTarget(prepared));
    try {
      await options.beforeStart?.(db, fixture.meta);
    } finally {
      db.close();
    }
  };
  if (source === "empty") {
    const sut = await startSut(
      keep,
      { SLACK_DISABLE: "true" },
      extraEnv,
      undefined,
      engine,
      async (prepared) => {
        if (engine === "sqlite") await Bun.write(prepared.dbPath, fixture.file);
        await inspect(prepared);
      },
      "empty",
      { allowFailure: options.allowBootFailure },
    );
    return { sut, fixture };
  }
  const restore = async (prepared: Sut) => {
    await restoreSqliteFixture(prepared.dbPath, fixture);
    const keyFile = prepared.env.SECRETS_ENCRYPTION_KEY_FILE;
    if (keyFile && typeof fixture.meta.secretsKey === "string")
      await Bun.write(keyFile, fixture.meta.secretsKey);
    await inspect(prepared);
  };
  if (engine === "postgres" && fixture.postgres) {
    const native = fixture.postgres;
    fixture = { ...fixture, meta: native.meta };
    const sut = await startSut(
      keep,
      { SLACK_DISABLE: "true" },
      extraEnv,
      undefined,
      engine,
      async (prepared) => {
        await restorePostgresFixture(prepared.databaseUrl!, native.dump);
        const keyFile = prepared.env.SECRETS_ENCRYPTION_KEY_FILE;
        if (keyFile && typeof fixture.meta.secretsKey === "string")
          await Bun.write(keyFile, fixture.meta.secretsKey);
        await inspect(prepared);
      },
      "empty",
      { allowFailure: options.allowBootFailure },
    );
    return { sut, fixture };
  }
  if (engine === "sqlite") {
    const sut = await startSut(
      keep,
      { SLACK_DISABLE: "true" },
      extraEnv,
      undefined,
      engine,
      restore,
      "migrated",
      { allowFailure: options.allowBootFailure },
    );
    return { sut, fixture };
  }
  const staging = await startSut(
    keep,
    { SLACK_DISABLE: "true" },
    extraEnv,
    undefined,
    "sqlite",
    restore,
  );
  try {
    await stopSutProcess(staging);
    const sut = await startSut(
      keep,
      { SLACK_DISABLE: "true" },
      extraEnv,
      undefined,
      engine,
      async (prepared) => {
        await copySutKey(staging, prepared);
        const copy = await runDataCopyCli(staging.dbPath, prepared.databaseUrl ?? "");
        if (copy.exitCode !== 0) {
          throw new Error(
            `fixture ${fixture.name}: db-copy exited ${copy.exitCode}\n${copy.output.slice(-3000)}`,
          );
        }
      },
      // db-copy refuses a target that has tables.
      "empty",
    );
    return { sut, fixture };
  } finally {
    await stopSut(staging, keep);
  }
}

/** Give `target` the encryption key file of `source`, so copied secrets decrypt. */
export async function copySutKey(source: Sut, target: Sut): Promise<void> {
  const from = source.env.SECRETS_ENCRYPTION_KEY_FILE;
  const to = target.env.SECRETS_ENCRYPTION_KEY_FILE;
  if (from && to) await Bun.write(to, await Bun.file(from).text());
}

/** `agent-swarm db-copy --from <file> --to <url>` with the SUT's minimal environment. */
export async function runDataCopyCli(
  sqlitePath: string,
  databaseUrl: string,
): Promise<{ exitCode: number; output: string }> {
  const child = Bun.spawn(
    [
      "bun",
      "--no-env-file",
      "--no-orphans",
      "run",
      ...sqlitePreload,
      `${repoRoot}/src/cli.tsx`,
      "db-copy",
      "--from",
      sqlitePath,
      "--to",
      databaseUrl,
    ],
    {
      cwd: repoRoot,
      env: { ...minimalEnv(), DESPLEGA_TELEMETRY_ENV: "test" },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, output: `${stdout}\n${stderr}` };
}

/**
 * Restart only the API process while preserving every externalized SUT resource.
 * `extraEnv` applies to this process only; the next restart boots the base env again.
 */
export async function restartSut(
  sut: Sut,
  extraEnv: Record<string, string> = {},
  keep = false,
): Promise<void> {
  await stopSutProcess(sut);
  sut.logPath = `${sut.logPaths[0]}.restart-${sut.logPaths.length}`;
  sut.logPaths.push(sut.logPath);
  await launch(sut, keep, extraEnv, true);
  sut.startupError = undefined;
}

/** Probe the database process guard while the fixture API retains its lock. */
export async function probeSutExclusivity(sut: Sut): Promise<{ exitCode: number; log: string }> {
  const logPath = `${sut.logPaths[0]}.contender-${sut.logPaths.length}`;
  sut.logPaths.push(logPath);
  const spawned = spawnSutProcess(logPath, { ...sut.env, PORT: String(await reservedPort()) }, [
    "run",
    "src/http.ts",
  ]);
  let timer: Timer | undefined;
  try {
    const code = await Promise.race([
      spawned.child.exited,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Concurrent fixture API did not refuse the database")),
          20_000,
        );
      }),
    ]);
    await spawned.drains;
    return { exitCode: code, log: await Bun.file(logPath).text() };
  } finally {
    clearTimeout(timer);
    if (spawned.child.exitCode === null) spawned.child.kill("SIGKILL");
    await spawned.child.exited;
    await spawned.drains;
  }
}

export async function stopSut(sut: Sut, keep: boolean): Promise<void> {
  await stopSutProcess(sut);
  if (keep) {
    console.log(`KEEP db: ${keptDb(sut)}`);
    for (const path of sut.logPaths) console.log(`KEEP API log: ${path}`);
    for (const path of sut.tempPaths) console.log(`KEEP temp: ${path}`);
    return;
  }
  await deleteSutState(sut);
}
