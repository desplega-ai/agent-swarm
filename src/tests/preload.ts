import { Database } from "bun:sqlite";
import { afterEach } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveEncryptionKey } from "../be/crypto";
import { DB_RETENTION_ENV_KEYS } from "../be/db-retention-keys";
import { clearVolatileSecretsForTesting } from "../utils/secret-scrubber";
import { startHangWatchdog } from "./hang-watchdog";

startHangWatchdog();

// A swarm worker's shell carries its agent and task ids, the live API URL and key, and
// every provider credential. An adapter under test that inherits them starts a real agent
// which can act on the worker's own task. So in a worker shell keep only what the suite
// needs; a new worker variable is then dropped without an edit here. The separate HOME
// hides the CLI logins on disk from the real CLIs that some suites start against fake endpoints.
const KEEP_IN_WORKER_SHELL =
  /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LC_ALL|TERM|TMPDIR|CI|NODE_ENV|BUN_\w+|SWARM_TESTS_LOCKED|SWARM_TEST_\w+|SWARM_SCRIPT_WARM_DEPTH|SWARM_SKIP_SANDBOX_SPAWN_TESTS|AGENT_SWARM_TEST_\w+|TEST_HANG_WATCHDOG_MS|STORAGE_TEST_POSTGRES_URL|STORAGE_TX_REPLAY|RBAC_LIFECYCLE_E2E|UPDATE_UI_SPEC_FIXTURES)$/;
if (["AGENT_ID", "AGENT_SWARM_AGENT_ID", "AGENT_SWARM_TASK_ID"].some((key) => process.env[key])) {
  for (const key of Object.keys(process.env)) {
    if (!KEEP_IN_WORKER_SHELL.test(key)) delete process.env[key];
  }
  process.env.HOME = join(tmpdir(), "agent-swarm-test-home");
  mkdirSync(process.env.HOME, { recursive: true });
}

// Without `env`, Bun.spawn hands the child the env this process started with, not
// `process.env`, so a child would still see every key removed in this file.
const bunSpawn = Bun.spawn as (...args: unknown[]) => unknown;
Object.assign(Bun, {
  spawn: (first: unknown, options?: { env?: unknown }) =>
    Array.isArray(first)
      ? bunSpawn(first, { ...options, env: options?.env ?? process.env })
      : bunSpawn({ ...(first as object), env: (first as { env?: unknown }).env ?? process.env }),
});

// Worker deployments configure Slack rendering, links, organization, and provider defaults.
// Start tests from the same unset defaults as CI; suites can still opt in by
// setting their own values after the preload runs.
for (const key of Object.keys(process.env)) {
  if (
    key.startsWith("SLACK_") ||
    [
      "COMB_ENABLED",
      "SYSTEM_ONE_DEFAULT_PROVIDER",
      "SYSTEM_ONE_EXTRACT_DEFAULT_PROVIDER",
      "APP_URL",
      "AGENT_FS_API_URL",
      "AGENT_FS_PROXY",
      "AGENT_FS_PUBLIC_URL",
      "AGENT_FS_LIVE_URL",
      "AGENT_FS_LINK_TARGET",
      "AGENT_FS_DEFAULT_ORG_ID",
      "AGENT_FS_DEFAULT_DRIVE_ID",
      "SWARM_ORG_NAME",
      "SWARM_ORG_WEBSITE",
      "EMBEDDING_QUERY_PREFIX",
      "EMBEDDING_DOCUMENT_PREFIX",
    ].includes(key)
  ) {
    delete process.env[key];
  }
}

// The API drain (src/be/api-drain.ts) is off unless API_DRAIN_MAX_MS is set,
// but a shell can inherit it (a swarm worker container gets the deploy's value).
// Test servers are stopped with SIGTERM and their fixtures leave in_progress rows
// on fresh agents, so an inherited cap would make every teardown wait it out.
// Force it off here; spawned servers inherit this, and suites that exercise the
// drain set API_DRAIN_MAX_MS for their own server.
process.env.API_DRAIN_MAX_MS = "0";

// A test file stops the `bun src/http.ts` server it spawned in `afterAll`. A run
// that ends without teardown (SIGKILL, the hang watchdog, a dead `--parallel`
// coordinator) skips that, and a worker's own process group hides the server from
// a group kill, so it lived on under PID 1. This is the env form of Bun's
// `--no-orphans`: every Bun child that inherits it exits when its parent dies.
process.env.BUN_FEATURE_FLAG_NO_ORPHANS = "1";

// A server spawned on a fresh database is a new install, so it would store the
// default retention values and run live sweeps (src/be/db-retention-defaults.ts).
// A key the env sets at first boot is left alone, and `0` is not a valid
// horizon, so spawned servers inherit retention off. Suites that test the seed
// or a sweep set their own values; the afterEach below puts `0` back, so the
// guard also holds when files share one process.
function turnRetentionOffForSpawnedServers(): void {
  for (const envKey of DB_RETENTION_ENV_KEYS) {
    process.env[envKey] = "0";
  }
  // The same seed stores WORKTREE_REAPER_MODE=on; keep the pre-seed dry-run
  // so a worker the suite spawns never removes a worktree.
  process.env.WORKTREE_REAPER_MODE = "dry-run";
}
turnRetentionOffForSpawnedServers();

// Credential and provider-routing tests assume no Anthropic credentials, as
// on CI. A developer shell (or a repo .env, which Bun loads before this file)
// often sets them, for example a Claude Code session behind a proxy. Then
// ~17 tests fail locally and the pre-push hook blocks the push. Remove them
// here; spawned servers inherit the cleaned env, and suites that need a
// value set their own. The Grok Build plan goes too: with it the grok adapter
// skips the tests' fake binary and starts a real agent through the Cursor SDK.
for (const key of [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "GROK_BUILD_API_KEY",
  "GROK_PLAN_CONNECTED",
]) {
  delete process.env[key];
}

// @hono/node-server (pulled in transitively by @modelcontextprotocol/sdk's
// streamableHttp transport) replaces globalThis.Response/Request with its own
// lightweight Node-adapter classes the first time getRequestListener() runs.
// Bun.serve rejects those ("Expected a Response object, but received
// '_Response'"), so every suite that constructs a `new Response()` AFTER an
// MCP-HTTP test fails — but only under file orders where the MCP tests run
// first, which is why this bites Linux CI and not macOS (bun's test-file order
// is platform-dependent and not controllable via CLI args). Pin the natives
// back after every test.
const nativeResponse = globalThis.Response;
const nativeRequest = globalThis.Request;
afterEach(() => {
  clearVolatileSecretsForTesting();
  turnRetentionOffForSpawnedServers();
  if (globalThis.Response !== nativeResponse) {
    globalThis.Response = nativeResponse;
  }
  if (globalThis.Request !== nativeRequest) {
    globalThis.Request = nativeRequest;
  }
});

// macOS ships a system libsqlite3 compiled WITHOUT dynamic extension loading, so
// `require("sqlite-vec").load(db)` throws and the hybrid-search vector arm is
// silently disabled — the memory-hybrid tests then see retrievalSource "fts"
// instead of "hybrid" and fail. Homebrew's sqlite IS built with extension
// support, so point bun:sqlite at it before the first Database opens
// (setCustomSQLite must run exactly once, before any connection). Guarded to
// darwin + file-exists, so this is a no-op on Linux CI and on machines without
// Homebrew sqlite (which keep the existing in-memory-cosine fallback behavior).
if (process.platform === "darwin") {
  for (const candidate of [
    "/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib",
    "/usr/local/opt/sqlite/lib/libsqlite3.dylib",
  ]) {
    if (existsSync(candidate)) {
      try {
        Database.setCustomSQLite(candidate);
      } catch {
        // Already loaded or unavailable — fall back to in-memory cosine.
      }
      break;
    }
  }
}

// Prevent tests from making real network calls to LLM providers.
// The RawLlmExecutor tests already handle both success and failure paths,
// so removing the key just forces the fast failure path (~0ms vs ~2s of API calls).
delete process.env.OPENROUTER_API_KEY;

// Same reason for GitHub: the webhook handlers react 👀 on the triggering item with
// the App token or, failing that, `GITHUB_TOKEN`. A developer shell that exports
// GITHUB_TOKEN would otherwise send real reactions to api.github.com from every
// handler test. Suites that exercise the PAT path set it themselves.
delete process.env.GITHUB_TOKEN;

// Deployment flags must not change the test suite's default registration and
// task-admission contracts. Multi-runtime suites opt in by setting this to "true"
// and restore it themselves. Tests of the code default explicitly delete it.
process.env.MULTI_RUNTIME_ENABLED = "false";

// Fixed fixture key for deterministic test runs (32 bytes of 0x00, base64-encoded).
// Never used in production — the key bootstrap's `:memory:` special case requires
// an explicit env-var key, so we set one here before initDb runs. Individual tests
// may swap this out via __resetEncryptionKeyForTests + env mutation.
process.env.SECRETS_ENCRYPTION_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

// Resolve the fixed fixture key without importing src/be/db or opening SQLite,
// so non-DB test files (over half the suite) skip DB setup entirely while tests
// calling getEncryptionKey() before initDb() still find a resolved key.
resolveEncryptionKey(":memory:");

// Build or load the pre-migrated SQLite template lazily on first access so test
// files that never touch SQLite pay zero DB import, hashing, or deserialization
// cost. Under `bun test --parallel` (which implies --isolate), preload runs once
// per test file. Tests that clear or replace globalThis.__testMigrationTemplate
// hit the setter and override the lazy value normally.
let cachedMigrationTemplate: Uint8Array | undefined;
let migrationTemplateLoaded = false;
let migrationTemplateOverridden = false;

Object.defineProperty(globalThis, "__testMigrationTemplate", {
  configurable: true,
  enumerable: true,
  get(): Uint8Array | undefined {
    if (migrationTemplateOverridden) return cachedMigrationTemplate;
    if (!migrationTemplateLoaded) {
      migrationTemplateLoaded = true;
      cachedMigrationTemplate = loadOrBuildMigrationTemplate();
    }
    return cachedMigrationTemplate;
  },
  set(value: Uint8Array | undefined) {
    migrationTemplateOverridden = true;
    cachedMigrationTemplate = value;
  },
});

function migrationTemplateCacheKey(): string {
  // Populate the registry before hashing; runtime boot loads this lazily.
  require("../be/seed-prompt-templates");
  const { getAllTemplateDefinitions } =
    require("../prompts/registry") as typeof import("../prompts/registry");

  const hash = createHash("sha256");
  hash.update(`bun:${Bun.version}\n`);
  const inputs = [
    join(import.meta.dir, "preload.ts"),
    join(import.meta.dir, "../be/db.ts"),
    join(import.meta.dir, "../be/db/runtime.ts"),
    join(import.meta.dir, "../be/seed-prompt-templates.ts"),
  ];
  const migrationsDir = join(import.meta.dir, "../be/migrations");
  for (const name of readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    inputs.push(join(migrationsDir, name));
  }
  for (const file of inputs) {
    hash.update(`${file}\n`);
    hash.update(readFileSync(file));
    hash.update("\n");
  }
  hash.update(JSON.stringify(getAllTemplateDefinitions()));
  return hash.digest("hex").slice(0, 32);
}

function loadOrBuildMigrationTemplate(): Uint8Array {
  const cacheEnabled = process.env.AGENT_SWARM_TEST_TEMPLATE_CACHE !== "0";
  const prewarmedPath = cacheEnabled ? process.env.AGENT_SWARM_TEST_TEMPLATE_PATH : undefined;
  if (prewarmedPath && existsSync(prewarmedPath)) {
    try {
      return new Uint8Array(readFileSync(prewarmedPath));
    } catch {
      // Fall through to normal cache key / cold build.
    }
  }

  const cacheDir = join(tmpdir(), "agent-swarm-test-template");
  const key = cacheEnabled ? migrationTemplateCacheKey() : null;
  const cachePath = key ? join(cacheDir, `${key}.sqlite`) : null;

  if (cachePath && existsSync(cachePath)) {
    try {
      return new Uint8Array(readFileSync(cachePath));
    } catch {
      // Partial or unreadable entry: rebuild below and overwrite it.
    }
  }

  const { closeDb, getDb, initDb } = require("../be/db") as typeof import("../be/db");
  initDb(":memory:");
  const template = getDb().serialize();
  closeDb();

  if (cachePath && key) {
    try {
      mkdirSync(cacheDir, { recursive: true });
      // Atomic publish: parallel workers that miss at the same time each write
      // their own temp file, and rename makes the final path appear whole.
      const tmpPath = join(cacheDir, `${key}.${process.pid}.tmp`);
      writeFileSync(tmpPath, template);
      renameSync(tmpPath, cachePath);
      // Evict entries untouched for a day (other branches' keys, orphaned
      // .tmp files from killed workers). Pruning by age instead of "everything
      // but my key" lets two checkouts with different migrations share the dir.
      const cutoff = Date.now() - 24 * 60 * 60 * 1000;
      for (const name of readdirSync(cacheDir)) {
        const entry = join(cacheDir, name);
        if (entry === cachePath) continue;
        try {
          if (statSync(entry).mtimeMs < cutoff) unlinkSync(entry);
        } catch {}
      }
    } catch {
      // Cache is an optimization only; the in-memory template is already built.
    }
  }

  return template;
}
