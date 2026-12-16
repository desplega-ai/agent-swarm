import { randomBytes } from "node:crypto";
import { basename, resolve } from "node:path";
import type { SlackMock } from "@desplega.ai/slack-mock";
import { type SimulatedAgent, type SimulatedAgentOptions, startSimulatedAgent } from "./agent-sim";
import {
  type CliResult,
  calledCliCommands,
  cleanupCliTemp,
  runCli,
  setCliCoverageDir,
} from "./cli";
import {
  type CoverageManifest,
  coverageFrom,
  EMPTY_MANIFEST,
  emptyCoverage,
  fetchUniverse,
  loadManifest,
} from "./coverage";
import {
  type DbFixture,
  dropPostgresTemplate,
  openReadOnlyDb,
  type ReadOnlyDb,
  type SqlQuery,
  seedOfflineDb,
} from "./db";
import { runHarnessLeg, stopHarnessChildren } from "./harness";
import {
  type ApiClient,
  createApiClient,
  pollUntil,
  recordedHttpCalls,
  recordHttpCall,
  truncateHttpCalls,
} from "./http";
import {
  calledMcpTools,
  createMcpConnector,
  listedMcpTools,
  mcpToolsMark,
  restoreMcpTools,
} from "./mcp";
import { type MockLlm, startMockLlm } from "./mocks/llm";
import { loadQuarantine, quarantineProblems } from "./quarantine";
import {
  type E2eResult,
  evaluateGates,
  failsRun,
  helpText,
  type Options,
  parseOptions,
  printHarness,
  printScenario,
  printTotals,
  type ScenarioResult,
  SkipError,
  type StorageCounts,
  writeReports,
  writeResultJson,
} from "./report";
import { rerunPlan, settleRerun } from "./rerun";
import { loadScenarios } from "./scenarios/registry";
import { enableSlackDelegation, enableSlackRenderV2Only } from "./scenarios/slack-helpers";
import { assignShards, coverageInputs, type Observations } from "./shard";
import { TIMINGS_PATH } from "./shard-timings";
import { type SlackHarness, startSlackMock, stopSlackMock } from "./slack";
import {
  copySutKey,
  type FixtureBootOptions,
  probeSutExclusivity,
  repoRoot,
  restartSut,
  type Sut,
  startFixtureSut,
  startSut,
  stopSut,
  stopSutProcess,
  sutDbTarget,
  tailLog,
} from "./sut";

export type ScenarioContext = {
  api: ApiClient;
  connectMcp: ReturnType<typeof createMcpConnector>;
  baseUrl: string;
  apiKey: string;
  db: ReadOnlyDb;
  slack: SlackMock;
  /** Mock inference host: journal of what the server sent, scriptable answers. */
  llm: MockLlm;
  /**
   * Start a simulated agent that polls and settles tasks over the API. The runner stops
   * every agent a scenario started when the scenario ends, so a lingering poller cannot
   * steal the next scenario's pool tasks. Stop earlier yourself when the scenario needs it.
   */
  startAgent: (options?: SimulatedAgentOptions) => Promise<SimulatedAgent>;
  /** Count a request made outside `ctx.api` (raw fetch, WebSocket, SSE) toward coverage. */
  recordHttpCall: typeof recordHttpCall;
  /** Read a manifest state surface while the scenario holds a transient state. */
  captureStateSurface: (name: string) => void;
  /** The environment the SUT booted with (ports for stand-ins, feature flags). Read-only. */
  sutEnv: Readonly<Record<string, string>>;
  /** The SUT's stdout/stderr so far (current process only). Compare lengths to read what a step added. */
  sutLog: () => Promise<string>;
  log: (message: string) => void;
  /**
   * Mark a Slack thread for the visuals renderer (`--visuals`). `journal` is the `file` of a
   * `slackJournal()` result, for a thread on a mock the scenario started itself. Default:
   * the journal of the run's Socket Mode mock.
   */
  markThread: (label: string, channel: string, ts: string, journal?: string) => void;
  /**
   * A journal for a Slack mock that the scenario starts itself: start the mock with `path`
   * as its `dataFile` and pass `file` to `markThread`. Undefined without `--visuals`, and
   * on a rerun (a rerun keeps no thread marks).
   */
  slackJournal: () => SlackJournal | undefined;
  /** `env` adds variables to the restarted process only; the next restart drops them. */
  restartSut: (options?: { env?: Record<string, string> }) => Promise<void>;
  /**
   * Boot a second API on a named fixture or a prepared SQLite image (Slack off).
   * The main SUT keeps running. Call `stop` when done; the runner stops it otherwise.
   * `env` adds variables to this API only.
   */
  startFixtureSut: (
    fixture: string | DbFixture,
    env?: Record<string, string>,
    options?: FixtureBootOptions,
  ) => Promise<FixtureSut>;
  /**
   * The data copy of decision D11 (check 20), whatever engine the run uses: boot a new
   * source API on a SQLite file. `copy()` stops it, runs `agent-swarm db-copy` into a new
   * Postgres database (needs E2E_POSTGRES_URL) and boots a target API on the copy with
   * the source's encryption key. The runner stops both otherwise. `env` adds variables to
   * both APIs (for example `ctx.llm.env`, so memories get embeddings).
   */
  startDataCopy: (options?: { env?: Record<string, string> }) => Promise<DataCopyPair>;
  nonce: string;
};
export type DataCopyPair = {
  source: ApiClient;
  /**
   * `beforeCopy` runs after the source API stopped and before the copy that the target
   * boots on: a scenario can change the SQLite file as a deployment would leave it, and
   * run copies that must be refused (`runCopy`) into the same empty target database.
   * `args` are more `db-copy` options for the copy that the target boots on.
   */
  copy: (step?: {
    args?: string[];
    beforeCopy?: (at: {
      sourcePath: string;
      targetUrl: string;
      runCopy: () => Promise<CliResult>;
    }) => Promise<void>;
  }) => Promise<{
    cli: CliResult;
    target: ApiClient;
    /** The same copy again into the target database, while the target API holds it. */
    recopy: () => Promise<CliResult>;
    /** The source SQLite file (its API is stopped) and the target database URL. */
    sourcePath: string;
    targetUrl: string;
    /** Read-only handles on the source file and on the copy. */
    sourceDb: ReadOnlyDb;
    targetDb: ReadOnlyDb;
    /**
     * Stop the target API and start it again on the copy, as a later start or a later
     * release does. `env` applies to that process only.
     */
    restartTarget: (env?: Record<string, string>) => Promise<void>;
    /** The output of the target API process that runs now (each start has its own). */
    targetLog: () => Promise<string>;
  }>;
  stop: () => Promise<void>;
};
export type SlackJournal = { file: string; path: string };
export type FixtureSut = {
  api: ApiClient;
  connectMcp: ReturnType<typeof createMcpConnector>;
  baseUrl: string;
  db: ReadOnlyDb;
  /** The fixture's companion JSON (ids and values it holds). */
  meta: Record<string, unknown>;
  /** The failure from an explicitly permitted failed initial boot. */
  startupError?: string;
  log: () => Promise<string>;
  restart: (options?: {
    env?: Record<string, string>;
    allowFailure?: boolean;
    /** Historical fixture edits only. The API and assertion connection stop first. */
    offline?: SqlQuery[];
  }) => Promise<void>;
  probeExclusivity: () => Promise<{ exitCode: number; log: string }>;
  stop: () => Promise<void>;
};
export type Scenario = {
  name: string;
  /**
   * Explicit run order. Scenarios execute in ascending `order`, never
   * filesystem/import order — several scenarios carry cross-scenario state
   * (see the slack-delegation-* files), so a directory-scan registry cannot
   * be allowed to reorder them implicitly. Leave gaps (10, 20, 30, ...) so a
   * new scenario can slot in without renumbering its neighbors.
   */
  order: number;
  /**
   * Tags a CI workflow can select on instead of a hardcoded scenario-name
   * list (see .github/workflows/slack-visuals.yml's `--group` usage). A new
   * scenario joins a workflow by declaring the group here, not by editing
   * the workflow file. A scenario in a `visuals-*` group must live in a
   * `slack-*.ts` file: slack-visuals.yml starts on those paths only.
   */
  groups?: string[];
  /**
   * Scenarios whose state this one reads (lower `order` only). A failed scenario reruns
   * once on a fresh API and DB; these replay first, in order, so the rerun starts from the
   * same state. Leave it empty when the scenario passes alone (`--only <name>`).
   */
  needs?: string[];
  run: (ctx: ScenarioContext) => Promise<void>;
};

type BaseContext = Omit<ScenarioContext, "markThread" | "slackJournal">;

/** Journals of the Slack mocks that scenarios start themselves (see `slackJournal`). */
const EXTRA_JOURNAL_PREFIX = "slack-http-journal-";
type ThreadMark = {
  scenario: string;
  label: string;
  channel: string;
  ts: string;
  journal?: string;
};

const MANIFEST_PATH = `${import.meta.dir}/coverage-manifest.json`;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function runScenario(scenario: Scenario, ctx: ScenarioContext): Promise<ScenarioResult> {
  const started = Date.now();
  try {
    await scenario.run(ctx);
    return { name: scenario.name, status: "pass", durationMs: Date.now() - started };
  } catch (error) {
    return {
      name: scenario.name,
      status: error instanceof SkipError ? "skip" : "fail",
      durationMs: Date.now() - started,
      error: errorMessage(error),
    };
  }
}

/**
 * The MCP tool universe is what tools/list returns to a registered agent. Probing it
 * here, before any scenario, makes the denominator independent of which scenarios ran
 * (`--only` must not shrink the universe into a false 100%). The probe is a worker on
 * purpose: tool registration does not depend on role, and a lead would change task
 * routing (follow-up tasks, pool auto-assignment) for every later scenario.
 */
async function probeToolUniverse(
  api: ApiClient,
  connectMcp: ReturnType<typeof createMcpConnector>,
  nonce: string,
  runtimeInstanceId?: string,
): Promise<void> {
  const registered = await api("POST", "/api/agents", {
    body: {
      name: `e2e-universe-probe-${nonce}`,
      role: "worker",
      status: "online",
      runtimeInstanceId,
    },
  });
  if (registered.status !== 201) {
    throw new Error(`Registering the universe probe failed: ${registered.status}`);
  }
  const id = (registered.json as { id?: unknown }).id;
  if (typeof id !== "string") throw new Error("Universe probe has no id");
  const connection = await connectMcp(id);
  try {
    await connection.listTools();
  } finally {
    await connection.close();
  }
  // A live probe runtime can claim the next unassigned task before the test worker wakes.
  if (runtimeInstanceId) {
    const closed = await api("POST", "/close", {
      agentId: id,
      headers: { "X-Runtime-Instance-ID": runtimeInstanceId },
      body: {},
    });
    if (closed.status !== 204)
      throw new Error(`Closing the probe runtime failed: ${closed.status}`);
  }
}

/** One isolated environment: Slack mock, inference mock, API process and its DB. */
type Stack = { slack?: SlackHarness; llm?: MockLlm; sut?: Sut; db?: ReadOnlyDb };

const stacks = new Set<Stack>();
const activeAgents = new Set<SimulatedAgent>();
let cleaning = false;

async function stopActiveAgents(): Promise<void> {
  const agents = [...activeAgents];
  activeAgents.clear();
  await Promise.all(agents.map((agent) => agent.stop().catch(() => {})));
}

async function stopStack(stack: Stack, keep: boolean): Promise<void> {
  stacks.delete(stack);
  // Close the read-only handle before stopSut deletes the database files.
  stack.db?.close();
  if (stack.sut) await stopSut(stack.sut, keep);
  if (stack.slack) await stopSlackMock(stack.slack, keep);
  if (stack.llm) await stack.llm.stop();
}

async function cleanup(keep: boolean): Promise<void> {
  if (cleaning) return;
  cleaning = true;
  await stopActiveAgents();
  await stopHarnessChildren();
  for (const stack of [...stacks]) await stopStack(stack, keep);
  await cleanupCliTemp(keep);
  // Also under --keep: each kept database is a full clone and does not need its template.
  await dropPostgresTemplate().catch((error) =>
    console.error(`Could not drop the Postgres template database: ${errorMessage(error)}`),
  );
}

/** A SUT that ignores --tx-replay would pass every scenario without replay: refuse that. */
async function assertSutReplaysTransactions(logPath: string): Promise<void> {
  const log = await Bun.file(logPath).text();
  if (!log.includes("[storage] tx-replay on:")) {
    throw new Error(
      `--tx-replay: the API never reported replay mode in ${logPath}; it is not replaying transactions`,
    );
  }
}

/** A SUT that ignores DATABASE_URL would pass every scenario on the default engine: refuse that. */
function assertSutUsesDatabase(db: ReadOnlyDb, engine: string): void {
  // The runner applies the migration chain before the SUT starts (the db-query
  // reader role needs the tables), or clones a template that holds it, so a migrated
  // schema alone proves nothing. Only API startup records ownership conversion,
  // even when the operator has disabled every built-in kind.
  let seeded: unknown;
  try {
    seeded = db.get(
      "SELECT 1 AS present FROM seed_state WHERE kind = 'maintenance' AND key = 'extension-asset-hash-v2'",
    );
  } catch (error) {
    throw new Error(
      `--engine ${engine}: the per-run database has no seed_state table (${errorMessage(error)}); the API is not using DATABASE_URL`,
    );
  }
  if (!seeded) {
    throw new Error(
      `--engine ${engine}: the API wrote no conversion marker into the per-run database; it is not using DATABASE_URL`,
    );
  }
}

async function bootStack(options: Options, manifest: CoverageManifest, journalPath?: string) {
  const stack: Stack = {};
  stacks.add(stack);
  try {
    const slack = await startSlackMock(options.keep, journalPath);
    stack.slack = slack;
    const llm = await startMockLlm();
    stack.llm = llm;
    const sut = await startSut(
      options.keep,
      { ...slack.mock.env, ...llm.env },
      options.sutEnv,
      options.coverageDir,
      options.engine,
    );
    stack.sut = sut;
    try {
      await slack.mock.waitForConnection(60_000);
    } catch (error) {
      sut.flushLog();
      throw new Error(
        `Slack socket mode never connected: ${errorMessage(error)}\nLast 40 lines of ${sut.logPath}:\n${await tailLog(sut.logPath, 40)}`,
      );
    }
    const db = openReadOnlyDb(sutDbTarget(sut));
    stack.db = db;
    if (options.engine !== "sqlite") assertSutUsesDatabase(db, options.engine);
    if (options.txReplay) await assertSutReplaysTransactions(sut.logPath);
    const api = createApiClient(sut.baseUrl, sut.apiKey);
    const connectMcp = createMcpConnector(sut.baseUrl, sut.apiKey);
    const nonce = randomBytes(6).toString("hex");
    await probeToolUniverse(
      api,
      connectMcp,
      nonce,
      /^(false|0)$/i.test(sut.env.MULTI_RUNTIME_ENABLED?.trim() ?? "false")
        ? undefined
        : crypto.randomUUID(),
    );
    const captured = new Map<string, Set<string>>();
    const ctx: BaseContext = {
      api,
      connectMcp,
      baseUrl: sut.baseUrl,
      apiKey: sut.apiKey,
      db,
      slack: slack.mock,
      llm,
      async startAgent(agentOptions) {
        const agent = await startSimulatedAgent({ api, nonce }, agentOptions);
        activeAgents.add(agent);
        return agent;
      },
      recordHttpCall,
      captureStateSurface(name) {
        if (!options.strict && !options.shard) return;
        const spec = manifest.stateSurfaces.find((surface) => surface.name === name);
        if (!spec) throw new Error(`Unknown coverage state surface: ${name}`);
        captured.set(spec.query, readStateValues(db, spec.query, captured.get(spec.query)));
      },
      sutEnv: sut.env,
      async sutLog() {
        sut.flushLog();
        return Bun.file(sut.logPath).text();
      },
      async startFixtureSut(source, env = {}, fixtureOptions = {}) {
        const fixtureStack: Stack = {};
        stacks.add(fixtureStack);
        const { sut: fixtureSut, fixture } = await startFixtureSut(
          options.keep,
          source,
          { ...options.sutEnv, ...env },
          options.engine,
          fixtureOptions,
        );
        fixtureStack.sut = fixtureSut;
        const fixtureDb = openReadOnlyDb(sutDbTarget(fixtureSut));
        fixtureStack.db = fixtureDb;
        const handle: FixtureSut = {
          api: createApiClient(fixtureSut.baseUrl, fixtureSut.apiKey),
          connectMcp: createMcpConnector(fixtureSut.baseUrl, fixtureSut.apiKey),
          baseUrl: fixtureSut.baseUrl,
          db: fixtureDb,
          meta: fixture.meta,
          startupError: fixtureSut.startupError,
          async log() {
            fixtureSut.flushLog();
            return Bun.file(fixtureSut.logPath).text();
          },
          async restart(step = {}) {
            fixtureDb.close();
            await stopSutProcess(fixtureSut);
            if (step.offline) await seedOfflineDb(sutDbTarget(fixtureSut), step.offline);
            try {
              await restartSut(fixtureSut, step.env, options.keep);
              handle.startupError = undefined;
              if (options.txReplay) await assertSutReplaysTransactions(fixtureSut.logPath);
            } catch (error) {
              if (!step.allowFailure) throw error;
              handle.startupError = errorMessage(error);
            }
          },
          probeExclusivity: () => probeSutExclusivity(fixtureSut),
          stop: () => stopStack(fixtureStack, options.keep),
        };
        if (options.txReplay && !fixtureSut.startupError)
          await assertSutReplaysTransactions(fixtureSut.logPath);
        return handle;
      },
      async startDataCopy(copyOptions = {}) {
        const sourceStack: Stack = {};
        const targetStack: Stack = {};
        stacks.add(sourceStack);
        const pairEnv = { SLACK_DISABLE: "true", ...copyOptions.env };
        const source = await startSut(options.keep, pairEnv, options.sutEnv, undefined, "sqlite");
        sourceStack.sut = source;
        const copyCli = (databaseUrl: string, args: string[] = []) =>
          runCli(["db-copy", "--from", source.dbPath, "--to", databaseUrl, ...args], {
            env: { DESPLEGA_TELEMETRY_ENV: "test" },
            timeoutMs: 300_000,
          });
        return {
          source: createApiClient(source.baseUrl, source.apiKey),
          async copy(step = {}) {
            await stopSutProcess(source);
            stacks.add(targetStack);
            let cli: CliResult | undefined;
            const target = await startSut(
              options.keep,
              pairEnv,
              options.sutEnv,
              undefined,
              "postgres",
              async (prepared) => {
                await copySutKey(source, prepared);
                const targetUrl = prepared.databaseUrl ?? "";
                await step.beforeCopy?.({
                  sourcePath: source.dbPath,
                  targetUrl,
                  runCopy: () => copyCli(targetUrl),
                });
                cli = await copyCli(targetUrl, step.args);
              },
              // db-copy refuses a target that has tables.
              "empty",
            );
            targetStack.sut = target;
            if (!cli) throw new Error("db-copy did not run");
            // stopStack closes both handles before it deletes the databases.
            sourceStack.db = openReadOnlyDb(sutDbTarget(source));
            targetStack.db = openReadOnlyDb(sutDbTarget(target));
            return {
              cli,
              target: createApiClient(target.baseUrl, target.apiKey),
              recopy: () => copyCli(target.databaseUrl ?? ""),
              sourcePath: source.dbPath,
              targetUrl: target.databaseUrl ?? "",
              sourceDb: sourceStack.db,
              targetDb: targetStack.db,
              restartTarget: (env) => restartSut(target, env),
              async targetLog() {
                target.flushLog();
                return Bun.file(target.logPath).text();
              },
            };
          },
          async stop() {
            await stopStack(targetStack, options.keep);
            await stopStack(sourceStack, options.keep);
          },
        };
      },
      async restartSut(options) {
        const connectionCalls = slack.mock.apiCalls("apps.connections.open").length;
        // A scenario that moved Slack to HTTP mode has no socket to come back.
        const hadSocket = slack.mock.connectionCount > 0;
        db.close();
        await restartSut(sut, options?.env);
        if (!hadSocket) return;
        const reconnected = await pollUntil(
          () => slack.mock.apiCalls("apps.connections.open").length > connectionCalls,
          60_000,
        );
        if (!reconnected) {
          throw new Error("Restarted API did not request a new Slack socket-mode connection");
        }
        await slack.mock.waitForConnection(60_000);
      },
      log: console.log,
      nonce,
    };
    return { stack, sut, db, ctx, observe: () => observe(db, manifest, captured) };
  } catch (error) {
    await stopStack(stack, options.keep);
    throw error;
  }
}

type ProcessWriteStats = {
  commits: number;
  readOnlyCommits: number;
  rollbacks: number;
  writeStatements: number;
  windows: Record<
    string,
    {
      requests: number;
      maxRequestCommits: number;
      maxRequestCommitsPath: string;
      maxRequestWriteStatements: number;
      maxRequestWriteStatementsPath: string;
    }
  >;
};

/**
 * `--write-stats`: the file of each API process of the run (src/be/write-stats.ts). Each
 * is cumulative and rewritten after each transaction, so processes that started or
 * stopped during a scenario count too.
 */
async function readWriteStats(dir: string): Promise<ProcessWriteStats[]> {
  const files = [...new Bun.Glob("*.json").scanSync(dir)];
  return Promise.all(
    files.map(async (file) => (await Bun.file(`${dir}/${file}`).json()) as ProcessWriteStats),
  );
}

/** The API processes read this file at each request start: requests then belong to `name`. */
async function setWriteStatsWindow(dir: string, name: string): Promise<void> {
  await Bun.write(`${dir}/window.tmp`, name);
  await Bun.$`mv -f ${`${dir}/window.tmp`} ${`${dir}/window`}`.quiet();
}

function sumTotals(stats: ProcessWriteStats[]) {
  return stats.reduce(
    (sum, s) => ({
      commits: sum.commits + s.commits,
      readOnlyCommits: sum.readOnlyCommits + s.readOnlyCommits,
      rollbacks: sum.rollbacks + s.rollbacks,
      writeStatements: sum.writeStatements + s.writeStatements,
    }),
    { commits: 0, readOnlyCommits: 0, rollbacks: 0, writeStatements: 0 },
  );
}

/** `http POST api/apps/<uuid>` becomes `http POST api/apps/:id`, so two runs compare. */
function requestLabel(path: string): string {
  return path.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ":id");
}

/** Totals are differences of the sums; the request maximums come from the scenario's window. */
function scenarioCounts(
  name: string,
  before: ProcessWriteStats[],
  after: ProcessWriteStats[],
): StorageCounts {
  const start = sumTotals(before);
  const end = sumTotals(after);
  const counts: StorageCounts = {
    commits: end.commits - start.commits,
    readOnlyCommits: end.readOnlyCommits - start.readOnlyCommits,
    rollbacks: end.rollbacks - start.rollbacks,
    writeStatements: end.writeStatements - start.writeStatements,
    requests: 0,
    maxRequestCommits: 0,
    maxRequestCommitsPath: "",
    maxRequestWriteStatements: 0,
    maxRequestWriteStatementsPath: "",
  };
  for (const process of after) {
    const window = process.windows[name];
    if (!window) continue;
    counts.requests += window.requests;
    if (window.maxRequestCommits > counts.maxRequestCommits) {
      counts.maxRequestCommits = window.maxRequestCommits;
      counts.maxRequestCommitsPath = requestLabel(window.maxRequestCommitsPath);
    }
    if (window.maxRequestWriteStatements > counts.maxRequestWriteStatements) {
      counts.maxRequestWriteStatements = window.maxRequestWriteStatements;
      counts.maxRequestWriteStatementsPath = requestLabel(window.maxRequestWriteStatementsPath);
    }
  }
  return counts;
}

/** Run one scenario, then stop its pollers and scripted answers so none outlive it. */
async function runInStack(
  scenario: Scenario,
  ctx: BaseContext,
  markThread: ScenarioContext["markThread"],
  slackJournal: ScenarioContext["slackJournal"] = () => undefined,
): Promise<ScenarioResult> {
  const result = await runScenario(scenario, { ...ctx, markThread, slackJournal });
  await stopActiveAgents();
  ctx.llm.reset();
  return result;
}

async function printLogTails(sut: Sut): Promise<void> {
  sut.flushLog();
  const tails = await Promise.all(
    sut.logPaths.map(async (path) => `Last 40 lines of ${path}:\n${await tailLog(path, 40)}`),
  );
  console.error(tails.join("\n"));
}

/** Coverage that the final DB read may no longer show: a rerun's DB is gone once it stops, and the main DB is read after the reruns. */
type RerunObservations = { nodeTypes: Set<string>; stateValues: Map<string, Set<string>> };

function readStateValues(
  db: ReadOnlyDb,
  query: string,
  captured?: ReadonlySet<string>,
): Set<string> {
  const seen = new Set(captured);
  for (const row of db.query<{ value: unknown }>(query)) seen.add(String(row.value));
  return seen;
}

function observe(
  db: ReadOnlyDb,
  manifest: CoverageManifest,
  captured: ReadonlyMap<string, Set<string>>,
): RerunObservations {
  const stateValues = new Map<string, Set<string>>();
  for (const spec of manifest.stateSurfaces) {
    stateValues.set(spec.query, readStateValues(db, spec.query, captured.get(spec.query)));
  }
  const nodeTypes = new Set(
    db
      .query<{ nodeType: string }>('SELECT DISTINCT "nodeType" FROM workflow_run_steps')
      .map((row) => row.nodeType),
  );
  return { nodeTypes, stateValues };
}

/**
 * Rerun a failed scenario once, alone, on a fresh API process and DB, after replaying the
 * scenarios it `needs`. Coverage the replay records is dropped (the first pass counted it);
 * the rerun's own calls join the run's sets, which are unions, so nothing counts twice.
 */
async function rerunScenario(
  first: ScenarioResult,
  scenario: Scenario,
  all: readonly Scenario[],
  options: Options,
  manifest: CoverageManifest,
  observed: RerunObservations,
): Promise<ScenarioResult> {
  const callMark = recordedHttpCalls().length;
  const toolMark = mcpToolsMark();
  const noThreads = () => {};
  let booted: Awaited<ReturnType<typeof bootStack>> | undefined;
  try {
    const plan = rerunPlan(scenario, all);
    const replay = plan.slice(0, -1).map((prerequisite) => prerequisite.name);
    console.log(
      `RERUN ${scenario.name} on a fresh API and DB${replay.length > 0 ? ` after ${replay.join(", ")}` : ""}`,
    );
    booted = await bootStack(options, manifest);
    for (const prerequisite of plan.slice(0, -1)) {
      const result = await runInStack(prerequisite, booted.ctx, noThreads);
      if (result.status !== "pass") {
        throw new Error(
          `prerequisite ${prerequisite.name} did not pass: ${result.error ?? result.status}`,
        );
      }
    }
    truncateHttpCalls(callMark);
    restoreMcpTools(toolMark);
    const before = booted.observe();
    const rerun = await runInStack(scenario, booted.ctx, noThreads);
    const after = booted.observe();
    // Only what the rerun itself added, never what the replay produced.
    for (const type of after.nodeTypes) {
      if (!before.nodeTypes.has(type)) observed.nodeTypes.add(type);
    }
    for (const [query, values] of after.stateValues) {
      const seen = observed.stateValues.get(query) ?? new Set<string>();
      for (const value of values) if (!before.stateValues.get(query)?.has(value)) seen.add(value);
      observed.stateValues.set(query, seen);
    }
    if (rerun.status === "fail") await printLogTails(booted.sut);
    return settleRerun(first, rerun);
  } catch (error) {
    truncateHttpCalls(callMark);
    restoreMcpTools(toolMark);
    return settleRerun(first, { error: errorMessage(error) });
  } finally {
    if (booted) await stopStack(booted.stack, options.keep);
  }
}

/**
 * Two scenarios turn a Slack renderer flag on for the rest of a process. A shard that starts
 * after one never ran it, so it sets the flag state its first scenario would have had.
 */
async function enterShard(scenarios: readonly Scenario[], first: Scenario, ctx: BaseContext) {
  const orderOf = (name: string) =>
    scenarios.find((scenario) => scenario.name === name)?.order ?? Infinity;
  const entry = { ...ctx, markThread: () => {}, slackJournal: () => undefined };
  if (first.order > orderOf("slack-delegation-child-result")) await enableSlackDelegation(entry);
  else if (first.order > orderOf("slack-delegation-flag-off-repro")) {
    await enableSlackRenderV2Only(entry);
  }
}

async function main(): Promise<number> {
  const scenarios = await loadScenarios();
  const options = parseOptions(
    process.argv.slice(2),
    scenarios.map((scenario) => scenario.name),
    [...new Set(scenarios.flatMap((scenario) => scenario.groups ?? []))],
  );
  if (options.help) {
    console.log(helpText);
    return 0;
  }
  if (options.list) {
    for (const scenario of scenarios) console.log(scenario.name);
    return 0;
  }
  const shardOf = options.shard
    ? assignShards(scenarios, await Bun.file(TIMINGS_PATH).json())
    : undefined;
  const selected = scenarios.filter(
    (scenario) =>
      (!options.only || options.only.has(scenario.name)) &&
      !options.skip.has(scenario.name) &&
      (!options.group || scenario.groups?.includes(options.group)) &&
      (!options.shard || shardOf?.get(scenario.name) === options.shard.index),
  );
  // Fail before booting anything when the manifest itself is malformed. A shard loads it
  // so its state-surface values reach the merge job, which gates strict on the union.
  const manifest =
    options.strict || options.shard ? await loadManifest(MANIFEST_PATH) : EMPTY_MANIFEST;
  const quarantine = await loadQuarantine();
  const quarantineByName = new Map(quarantine.map((entry) => [entry.scenario, entry]));
  const quarantineIssues = quarantineProblems(
    quarantine,
    new Set(scenarios.map((scenario) => scenario.name)),
    new Date().toISOString().slice(0, 10),
  );

  const started = Date.now();
  const startedAt = new Date(started).toISOString();
  const visualsDir = options.visualsDir ? resolve(options.visualsDir) : undefined;
  const journalPath = visualsDir ? `${visualsDir}/slack-journal.jsonl` : undefined;
  if (visualsDir && journalPath) {
    await Bun.$`mkdir -p ${visualsDir}`.quiet();
    // A mock replays a journal that is already there, so a reused directory starts clean.
    const stale = [...new Bun.Glob(`${EXTRA_JOURNAL_PREFIX}*.jsonl`).scanSync(visualsDir)];
    for (const path of [journalPath, ...stale.map((file) => `${visualsDir}/${file}`)]) {
      await Bun.file(path)
        .delete()
        .catch(() => {});
    }
  }
  // A fresh directory: the report unions every lcov in it, and stale ones would count.
  if (options.coverageDir) await Bun.$`rm -rf ${options.coverageDir}`.quiet();
  // A fresh directory too: the counts of each scenario are differences of its sums.
  const writeStatsDir = options.writeStatsDir;
  if (writeStatsDir) await Bun.$`rm -rf ${writeStatsDir} && mkdir -p ${writeStatsDir}`.quiet();
  // CLI children write their lcov next to the API's, so rule 3 sees CLI lines too.
  setCliCoverageDir(options.coverageDir);
  const { sut, db, ctx, observe: observeMain } = await bootStack(options, manifest, journalPath);
  const api = ctx.api;
  const scenarioResults: ScenarioResult[] = [];
  const threadMarks: ThreadMark[] = [];
  // No reruns, coverage or gates yet: a reader must not take this file for a finished run.
  const writePartial = async (lastScenario: string) => {
    const result: E2eResult = {
      startedAt,
      durationMs: Date.now() - started,
      sut: { port: sut.port, dbPath: sut.dbPath, logPath: sut.logPath },
      scenarios: scenarioResults,
      harness: [],
      coverage: emptyCoverage(),
      gates: {
        minRouteCoverage: options.minRouteCoverage,
        minToolCoverage: options.minToolCoverage,
        strict: options.strict,
        failures: [`The run stopped after ${lastScenario}, before reruns and coverage.`],
        passed: false,
      },
      ok: false,
      partial: { completed: scenarioResults.length, lastScenario },
    };
    await writeResultJson(result, options.jsonPath);
  };
  if (options.shard && selected[0]) await enterShard(scenarios, selected[0], ctx);
  for (const scenario of selected) {
    // One journal file per extra mock, named after the scenario: the name does not depend
    // on which other scenarios ran.
    let extraJournals = 0;
    const slackJournal = (): SlackJournal | undefined => {
      if (!visualsDir) return undefined;
      extraJournals += 1;
      const file = `${EXTRA_JOURNAL_PREFIX}${scenario.name}-${extraJournals}.jsonl`;
      return { file, path: `${visualsDir}/${file}` };
    };
    let countsBefore: ProcessWriteStats[] | undefined;
    if (writeStatsDir) {
      countsBefore = await readWriteStats(writeStatsDir);
      await setWriteStatsWindow(writeStatsDir, scenario.name);
    }
    const result = await runInStack(
      scenario,
      ctx,
      (label, channel, ts, journal) => {
        if (!/^[a-z0-9-]+$/.test(label)) {
          throw new Error(`Invalid visual thread label: ${label}`);
        }
        threadMarks.push({ scenario: scenario.name, label, channel, ts, journal });
      },
      slackJournal,
    );
    if (writeStatsDir && countsBefore) {
      await setWriteStatsWindow(writeStatsDir, "");
      result.storage = scenarioCounts(
        scenario.name,
        countsBefore,
        await readWriteStats(writeStatsDir),
      );
    }
    scenarioResults.push(result);
    printScenario(result);
    // A harness leg runs one scenario and writes its file at the end. Its partial file would
    // carry no harness rows and read as the contract job's in the nightly report.
    if (options.harness.length === 0) await writePartial(result.name);
  }
  if (scenarioResults.some((result) => result.status === "fail")) await printLogTails(sut);

  // A failure reruns once, alone, on a fresh API: a pass there is `flaky`, not a failure.
  // Seeded with the main DB as the scenarios left it: a rerun or harness leg keeps the API up
  // past the 5 s boot sweep, which fails the `in_progress` tasks the strict gate needs.
  const rerunObserved = observeMain();
  const byName = new Map(scenarios.map((scenario) => [scenario.name, scenario]));
  for (const [index, first] of scenarioResults.entries()) {
    if (first.status !== "fail") continue;
    const settled = await rerunScenario(
      first,
      byName.get(first.name)!,
      scenarios,
      options,
      manifest,
      rerunObserved,
    );
    scenarioResults[index] = settled;
    printScenario(settled);
  }
  for (const result of scenarioResults) {
    const entry = quarantineByName.get(result.name);
    if (entry)
      result.quarantine = { owner: entry.owner, reason: entry.reason, expires: entry.expires };
  }

  const harnessResults = [];
  for (const provider of options.harness) {
    const result = await runHarnessLeg(
      provider,
      api,
      sut.baseUrl,
      sut.apiKey,
      ctx.nonce,
      options.harnessAttempts,
    );
    harnessResults.push(result);
    printHarness(result);
  }

  let coverage = emptyCoverage();
  let coverageError: string | undefined;
  let observations: Observations | undefined;
  try {
    observations = {
      universe: await fetchUniverse(api),
      knownScenarios: scenarios.map((scenario) => scenario.name),
      calls: [...recordedHttpCalls()],
      toolUniverse: [...listedMcpTools()],
      calledTools: [...calledMcpTools()],
      nodeTypes: [
        ...new Set([
          ...db
            .query<{ nodeType: string }>('SELECT DISTINCT "nodeType" FROM workflow_run_steps')
            .map((row) => row.nodeType),
          ...rerunObserved.nodeTypes,
        ]),
      ],
      // Process-wide, like the HTTP call journal. CLI scenarios declare no `needs`, so a
      // rerun replay never runs one.
      calledCommands: [...calledCliCommands()],
      stateValues: Object.fromEntries(
        manifest.stateSurfaces.map((spec) => [
          spec.query,
          [...readStateValues(db, spec.query, rerunObserved.stateValues.get(spec.query))],
        ]),
      ),
    };
    coverage = coverageFrom(
      observations.universe,
      coverageInputs(observations, scenarioResults, manifest),
    );
  } catch (error) {
    coverageError = `Coverage calculation failed: ${errorMessage(error)}`;
    console.error(coverageError);
  }
  const gates = evaluateGates(coverage, coverageError, options);
  const ok =
    !scenarioResults.some(failsRun) &&
    !harnessResults.some((leg) => leg.status === "fail") &&
    gates.passed &&
    quarantineIssues.length === 0;
  const result: E2eResult = {
    startedAt,
    durationMs: Date.now() - started,
    sut: { port: sut.port, dbPath: sut.dbPath, logPath: sut.logPath },
    scenarios: scenarioResults,
    harness: harnessResults,
    coverage,
    quarantine: { entries: quarantine, problems: quarantineIssues },
    gates,
    ok,
  };
  if (options.shard && observations) result.shard = { ...options.shard, observations };
  await writeReports(result, options.jsonPath, options.summaryPath);
  if (visualsDir) {
    await Bun.write(
      `${visualsDir}/manifest.json`,
      `${JSON.stringify(
        {
          profile: basename(visualsDir),
          sutEnv: options.sutEnv,
          journal: "slack-journal.jsonl",
          slackManifest: resolve(repoRoot, "slack-manifest.json"),
          scenarios: scenarioResults.map((scenario) => ({
            name: scenario.name,
            status: scenario.status,
            durationMs: scenario.durationMs,
            error: scenario.error ?? null,
            threads: threadMarks
              .filter((thread) => thread.scenario === scenario.name)
              // `journal` is left out of the JSON when the thread is on the run's Socket mock.
              .map(({ label, channel, ts, journal }) => ({ label, channel, ts, journal })),
          })),
        },
        null,
        2,
      )}\n`,
    );
  }
  printTotals(result);
  await cleanup(options.keep);
  // lcov lands when each API process stops, so count it after cleanup. Never fails the run.
  if (options.coverageDir) {
    const lcov = await Array.fromAsync(
      new Bun.Glob("*/lcov.info").scan({ cwd: options.coverageDir, onlyFiles: true }),
    ).catch(() => []);
    console.log(`Coverage: ${lcov.length} lcov file(s) in ${options.coverageDir}`);
  }
  return ok ? 0 : 1;
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void cleanup(false).finally(() => process.exit(1));
  });
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(errorMessage(error));
  await cleanup(false);
  process.exitCode = 1;
}
