import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { TooManyScriptRunsError } from "@desplega/extensions/runtime-operations";
import { runAppAction } from "../apps/action-runner";
import type { AppDefinition } from "../apps/definition";
import { EXTENSION_APP_SCRIPT_RUNS } from "../apps/extension-script";
import { type AppRecord, createApp, getApp, updateApp } from "../apps/store";
import { runAppSync } from "../apps/sync";
import { closeDb, createAgent, createScheduledTask, getDbClient, initDb } from "../be/db";
import { getScript, upsertScriptByName } from "../be/scripts/db";
import { setScriptEmbeddingProviderForTests } from "../be/scripts/embeddings";
import { runScriptAsExtensionWithRunCredential } from "../be/scripts/run-credential";
import * as runSaved from "../be/scripts/run-saved";
import appSyncRunSrc from "../be/seed-scripts/catalog/app-sync-run.ts" with { type: "text" };
import {
  disableExtension,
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
function definition(scriptId: string, connection?: string) {
  return {
    models: {
      feed: {
        columns: { key: { kind: "string" } },
        sources: {
          pull: {
            connector: "script",
            scriptId,
            joinKey: "key",
            ...(connection ? { connection } : {}),
          },
        },
      },
    },
    queries: {},
    actions: { pull: { kind: "script", scriptId } },
    pages: PAGE,
    defaultPage: "main",
  };
}

async function installPackage(name: string, connection?: string) {
  const app = JSON.stringify({
    format: "swarm-app-bundle/v1",
    app: {
      id: crypto.randomUUID(),
      name: `${name}-board`,
      definition: definition(REF, connection),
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

  test("only a managed app of the same principal-mode installation runs as the extension", async () => {
    const feeds = await installPackage("feeds");
    const other = await installPackage("other");

    const own = await appScriptBinding(feeds.app.id, feeds.script, "app action");
    expect(isVerified(own) && own.binding.extensionId).toBe(feeds.extension.id);

    // A managed app of another installation.
    expect(await appScriptBinding(other.app.id, feeds.script, "app action")).toEqual({
      refusal: expect.stringContaining('belongs to extension "feeds"'),
    });
    // A user's app (for example an imported copy).
    const mine = await createApp({
      name: "mine",
      definition: definition(feeds.script.id) as unknown as AppDefinition,
    });
    expect(await appScriptBinding(mine.id, feeds.script, "sync source")).toEqual({
      refusal: expect.stringContaining("only in an app that the same extension manages"),
    });
    // A detached package app is the user's.
    await getDbClient().run(
      "UPDATE extension_assets SET state = 'replaced' WHERE extensionId = ? AND kind = 'app'",
      [feeds.extension.id],
    );
    expect(await appScriptBinding(feeds.app.id, feeds.script, "app action")).toHaveProperty(
      "refusal",
    );
    await getDbClient().run(
      "UPDATE extension_assets SET state = 'managed' WHERE extensionId = ? AND kind = 'app'",
      [feeds.extension.id],
    );

    // A script read before another version was stored.
    expect(
      await appScriptBinding(feeds.app.id, { ...feeds.script, contentHash: "stale" }, "app action"),
    ).toEqual({ refusal: expect.stringContaining("changed while the run started") });

    // A script that no extension manages, and a legacy installation's script: as before.
    const { script: plain } = await upsertScriptByName({
      name: "plain-pull",
      scope: "global",
      source: SCRIPT,
      description: "Pull",
      intent: "Pull",
      signatureJson: "{}",
      embeddingMode: "skip",
    });
    expect(await appScriptBinding(feeds.app.id, plain, "app action")).toBeNull();
    await getDbClient().run("UPDATE extensions SET identityMode = 'legacy' WHERE id = ?", [
      other.extension.id,
    ]);
    expect(await appScriptBinding(other.app.id, other.script, "sync source")).toBeNull();

    // A disabled installation, and a script that differs from the package.
    await disableExtension(feeds.extension.id);
    expect(await appScriptBinding(feeds.app.id, feeds.script, "app action")).toEqual({
      refusal: expect.stringContaining("the extension is disabled"),
    });
    await enableExtension(feeds.extension.id);
    const { script: edited } = await upsertScriptByName({
      name: "feeds-pull",
      scope: "global",
      source: "export default async function pull() {\n  return [];\n}\n",
      description: "Pull",
      intent: "Pull",
      signatureJson: "{}",
      embeddingMode: "skip",
    });
    expect(await appScriptBinding(feeds.app.id, edited, "app action")).toEqual({
      refusal: expect.stringContaining("differs from the installed package"),
    });
  });

  test("an action and a sync pass run the package script as the extension", async () => {
    const feeds = await installPackage("feeds");
    const actor = `extension:${feeds.extension.id}@1`;
    const runScript = spyOn(scriptLoader, "runScript").mockResolvedValue(scriptOutput(RECORDS));
    const asAgent = spyOn(runSaved, "runSavedScriptAsAgent");
    try {
      const ran = await action(feeds.app, { value: "x" });
      expect(ran.status).toBe(200);
      const input = runScript.mock.calls[0]![0];
      // What a scheduled run gets: no agent, an extension credential, no secrets, connections,
      // agent-fs or file system. The person's input and the app contract arrive.
      expect(input).toMatchObject({
        agentId: "",
        fsMode: "none",
        egressSecrets: [],
        failedBindings: [],
        userConfig: {},
        apiConnections: [],
        mcpConnections: [],
        args: { value: "x", app: { id: feeds.app.id }, caller: { kind: "user", id: "u1" } },
      });
      expect(input.apiKey).toStartWith("aseext_");
      expect(input.agentFs).toBeUndefined();
      const runId = (ran.body as { run?: { id: string } }).run?.id;
      expect(
        await getDbClient().get<{ agentId: string; status: string }>(
          "SELECT agentId, status FROM script_runs WHERE id = ?",
          [runId],
        ),
      ).toEqual({ agentId: actor, status: "completed" });

      const sync = await runAppSync({ appId: feeds.app.id, invokedBy: "user:u1" });
      expect(sync.ok).toBe(true);
      expect(sync.passes[0]).toMatchObject({ created: 1 });
      expect(runScript.mock.calls[1]![0]).toMatchObject({
        agentId: "",
        apiConnections: [],
        args: { app: { id: feeds.app.id }, model: "feed", source: "pull" },
      });
      const syncRun = await getDbClient().get<{ agentId: string; args: string }>(
        "SELECT agentId, args FROM script_runs WHERE scriptName = 'feeds-pull' AND id != ?",
        [runId],
      );
      expect(syncRun?.agentId).toBe(actor);
      expect(JSON.parse(syncRun!.args)).toEqual({
        app: { id: feeds.app.id },
        model: "feed",
        source: "pull",
      });
      expect(asAgent).not.toHaveBeenCalled();
    } finally {
      runScript.mockRestore();
      asAgent.mockRestore();
    }
  });

  test("a refused run starts no script, and a legacy installation syncs as before", async () => {
    const feeds = await installPackage("feeds");
    const mine = await createApp({
      name: "mine",
      definition: definition(feeds.script.id) as unknown as AppDefinition,
    });
    const runScript = spyOn(scriptLoader, "runScript").mockResolvedValue(scriptOutput(RECORDS));
    const asAgent = spyOn(runSaved, "runSavedScriptAsAgent").mockResolvedValue(
      scriptOutput(RECORDS),
    );
    try {
      expect(await action(mine)).toMatchObject({
        status: 400,
        body: { code: "extension_script_not_runnable" },
      });
      const sync = await runAppSync({ appId: mine.id });
      expect(sync.passes[0]?.error).toStartWith("extension_script_not_runnable: ");
      expect(runScript).not.toHaveBeenCalled();
      expect(asAgent).not.toHaveBeenCalled();
      expect(
        await getDbClient().get<{ n: number }>("SELECT count(*) AS n FROM script_runs"),
      ).toEqual({ n: 0 });

      await getDbClient().run("UPDATE extensions SET identityMode = 'legacy' WHERE id = ?", [
        feeds.extension.id,
      ]);
      expect((await runAppSync({ appId: feeds.app.id })).ok).toBe(true);
      expect(asAgent).toHaveBeenCalledTimes(1);
      expect(runScript).not.toHaveBeenCalled();
    } finally {
      runScript.mockRestore();
      asAgent.mockRestore();
    }
  });

  test("a sync source with a connection never installs and never runs as the extension", async () => {
    await expect(installPackage("linked", "github")).rejects.toThrow(
      "which holds no script connection",
    );
    // A definition from before this check (for example a legacy app that moved to principal mode).
    const feeds = await installPackage("feeds");
    await updateApp(feeds.app.id, {
      definition: definition(feeds.script.id, "github") as unknown as AppDefinition,
    });
    const runScript = spyOn(scriptLoader, "runScript").mockResolvedValue(scriptOutput(RECORDS));
    try {
      const sync = await runAppSync({ appId: feeds.app.id });
      expect(sync.passes[0]?.error).toContain('connection "github"');
      expect(runScript).not.toHaveBeenCalled();
    } finally {
      runScript.mockRestore();
    }
  });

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
