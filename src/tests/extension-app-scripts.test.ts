import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { TooManyScriptRunsError } from "@desplega/extensions/runtime-operations";
import { runAppAction } from "../apps/action-runner";
import { EXTENSION_APP_SCRIPT_RUNS } from "../apps/extension-script";
import { type AppRecord, getApp } from "../apps/store";
import { runAppSync } from "../apps/sync";
import { closeDb, createAgent, createScheduledTask, getDbClient, initDb } from "../be/db";
import { getScript, upsertScriptByName } from "../be/scripts/db";
import { setScriptEmbeddingProviderForTests } from "../be/scripts/embeddings";
import { runScriptAsExtensionWithRunCredential } from "../be/scripts/run-credential";
import appSyncRunSrc from "../be/seed-scripts/catalog/app-sync-run.ts" with { type: "text" };
import {
  enableExtension,
  installExtensionWithAssets,
  stopExtensionRuntime,
} from "../extensions/lifecycle";
import { appScriptBinding, type VerifiedScriptRun } from "../extensions/managed-run";
import { executeScheduleScript } from "../scheduler/scheduler";
import * as scriptLoader from "../scripts-runtime/loader";

const TEST_DB_PATH = `./test-extension-app-scripts-${process.pid}.sqlite`;
const REF = "8c1d4a8e-2f4b-4c35-9a51-6f7d2a1b9c00";
const SCRIPT =
  "export default async function pull(args: any) {\n  return [{ key: 'a', fields: { key: 'a' } }];\n}\n";
const RECORDS = [{ key: "a", fields: { key: "a" } }];

const PAGE = {
  main: {
    title: "Main",
    root: "root",
    elements: { root: { type: "Stack", props: {}, children: [] } },
  },
};

/** A model fed by a sync source on the script, and a script action on it. */
function definition(scriptId: string) {
  return {
    models: {
      feed: {
        columns: { key: { kind: "string" } },
        sources: { pull: { connector: "script", scriptId, joinKey: "key" } },
      },
    },
    queries: {},
    actions: { pull: { kind: "script", scriptId } },
    pages: PAGE,
    defaultPage: "main",
  };
}

async function installPackage(name: string) {
  const app = JSON.stringify({
    format: "swarm-app-bundle/v1",
    app: {
      id: crypto.randomUUID(),
      name: `${name}-board`,
      definition: definition(REF),
    },
    rows: {},
    scripts: [
      { id: REF, name: `${name}-pull`, description: "Pull", intent: "Pull", source: "shipped" },
    ],
  });
  const { extension } = await installExtensionWithAssets({
    manifest: {
      name,
      description: "App script probe",
      version: "1.0.0",
      runtime: "api",
      assets: {
        scripts: [{ name: `${name}-pull`, file: "scripts/pull.ts", description: "Pull" }],
        apps: [{ file: "apps/board.json" }],
      },
    },
    files: { "scripts/pull.ts": SCRIPT, "apps/board.json": app },
    activate: false,
  });
  await enableExtension(extension.id);
  const script = (await getScript({ name: `${name}-pull`, scope: "global" }))!;
  const appId = (await getDbClient().get<{ assetId: string }>(
    "SELECT assetId FROM extension_assets WHERE extensionId = ? AND kind = 'app'",
    [extension.id],
  ))!.assetId;
  return { extension, script, app: (await getApp(appId))! };
}

const scriptOutput = (result: unknown): scriptLoader.RunScriptOutput => ({
  result,
  stdout: "",
  stderr: "",
  exitCode: 0,
  durationMs: 0,
  truncated: { stdout: false, stderr: false },
});

function action(app: AppRecord, input: Record<string, unknown> = {}) {
  return runAppAction({
    app,
    name: "pull",
    input,
    caller: { kind: "user", id: "u1" },
    actor: "user:u1",
  });
}

function isVerified(decision: unknown): decision is VerifiedScriptRun {
  return typeof decision === "object" && decision !== null && "binding" in decision;
}

async function removeDbFiles(): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    await Bun.file(TEST_DB_PATH + suffix)
      .delete()
      .catch(() => {});
  }
}

describe("package scripts of extension apps", () => {
  beforeAll(async () => {
    await removeDbFiles();
    initDb(TEST_DB_PATH);
    setScriptEmbeddingProviderForTests({
      name: "test/noop-extension-app-scripts",
      dimensions: 1,
      async embed() {
        return null;
      },
      async embedBatch(texts: string[]) {
        return texts.map(() => null);
      },
    });
  });

  afterAll(async () => {
    await stopExtensionRuntime();
    setScriptEmbeddingProviderForTests(null);
    closeDb();
    await removeDbFiles();
  });

  beforeEach(async () => {
    await stopExtensionRuntime();
    const client = getDbClient();
    for (const table of ["extensions", "apps", "scripts", "script_runs", "scheduled_tasks"]) {
      await client.run(`DELETE FROM ${table}`);
    }
  });

  // No API binds a managed app to another installation's script (bundle references are bound
  // at install, and the managed lock refuses definition writes), and a write between the read
  // and the check is a race. The black-box cases are in scripts/e2e/scenarios/extension-apps.ts.
  test("another installation's app and a stale script read never run as the extension", async () => {
    const feeds = await installPackage("feeds");
    const other = await installPackage("other");
    const own = await appScriptBinding(feeds.app.id, feeds.script, "app action");
    expect(isVerified(own) && own.binding.extensionId).toBe(feeds.extension.id);
    expect(await appScriptBinding(other.app.id, feeds.script, "app action")).toEqual({
      refusal: expect.stringContaining('belongs to extension "feeds"'),
    });
    expect(
      await appScriptBinding(feeds.app.id, { ...feeds.script, contentHash: "stale" }, "app action"),
    ).toEqual({ refusal: expect.stringContaining("changed while the run started") });
  });

  // Runs held open under controlled concurrency: the API cannot keep four script runs in
  // progress while a fifth call, a sync and a scheduled sync arrive.
  test("app runs hold at most half of the run slots, and never wait", async () => {
    const feeds = await installPackage("feeds");
    const lead = await createAgent({ name: "app-scripts-lead", isLead: true, status: "idle" });
    const release = Promise.withResolvers<void>();
    let held = 0;
    const runScript = spyOn(scriptLoader, "runScript").mockImplementation(async (input) => {
      if ((input.args as { hold?: boolean } | null)?.hold) {
        held++;
        await release.promise;
      }
      return scriptOutput(RECORDS);
    });
    const holding = Array.from({ length: EXTENSION_APP_SCRIPT_RUNS }, () =>
      action(feeds.app, { hold: true }),
    );
    try {
      for (let i = 0; i < 100 && held < EXTENSION_APP_SCRIPT_RUNS; i++) await Bun.sleep(10);
      expect(held).toBe(EXTENSION_APP_SCRIPT_RUNS);

      // An interactive action is refused at once with 429: nothing ran.
      expect(await action(feeds.app)).toMatchObject({
        status: 429,
        body: { code: "too_many_runs", error: expect.stringContaining("app actions and syncs") },
      });
      const sync = await runAppSync({ appId: feeds.app.id });
      expect(sync.passes[0]?.error).toStartWith("too_many_runs: ");

      // A scheduled sync that only the limit refused skips its fire: no error of the schedule.
      const { script: appSyncRun } = await upsertScriptByName({
        name: "app-sync-run",
        scope: "global",
        source: appSyncRunSrc as unknown as string,
        description: "Sync",
        intent: "Sync",
        signatureJson: "{}",
        embeddingMode: "skip",
      });
      const schedule = await createScheduledTask({
        name: "feeds-sync",
        intervalMs: 60_000,
        targetType: "script",
        scriptName: appSyncRun.name,
        scriptArgs: { appId: feeds.app.id },
        createdByAgentId: lead.id,
      });
      await expect(executeScheduleScript(schedule)).rejects.toBeInstanceOf(TooManyScriptRunsError);

      // The extension's own runs (hooks, workflows, schedules) still find a slot.
      const binding = (await appScriptBinding(
        feeds.app.id,
        feeds.script,
        "app action",
      )) as VerifiedScriptRun | null;
      const own = await runScriptAsExtensionWithRunCredential(
        { source: SCRIPT, args: {}, fsMode: "none" },
        binding!.binding,
        {},
        "inline",
      );
      expect(own.exitCode).toBe(0);
    } finally {
      release.resolve();
      const done = await Promise.all(holding);
      runScript.mockRestore();
      expect(done.map((result) => result.status)).toEqual(
        Array(EXTENSION_APP_SCRIPT_RUNS).fill(200),
      );
    }
  });
});
