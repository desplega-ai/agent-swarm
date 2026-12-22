import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { runAppAction } from "../apps/action-runner";
import { EXTENSION_APP_SCRIPT_RUNS } from "../apps/extension-script";
import { type AppRecord, getApp } from "../apps/store";
import { closeDb, getDbClient, initDb } from "../be/db";
import { setExtensionState } from "../be/extensions/db";
import * as scriptConnections from "../be/script-connections";
import * as credentialBroker from "../be/script-credential-broker";
import { getScript } from "../be/scripts/db";
import { setScriptEmbeddingProviderForTests } from "../be/scripts/embeddings";
import { runScriptAsExtensionWithRunCredential } from "../be/scripts/run-credential";
import {
  enableExtension,
  installExtensionWithAssets,
  stopExtensionRuntime,
} from "../extensions/lifecycle";
import { appScriptBinding, type VerifiedScriptRun } from "../extensions/managed-run";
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

  // The 429, the sync refusal and the skipped scheduled sync are in extension-apps.ts. The
  // fairness half needs a run of the extension that starts while app runs hold their slots: a
  // hook, workflow or schedule run started in process at that moment.
  test("the extension's own runs keep a slot while app runs hold theirs", async () => {
    const feeds = await installPackage("feeds");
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
      expect(await action(feeds.app)).toMatchObject({ status: 429 });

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

  // An installation that moved from legacy mode (it still has an `agentId`). No black-box test
  // sees these: a SQL connection that is left out, and a credential error that starts no run.
  test("a moved installation runs with its agent's credentials, or not at all", async () => {
    const { extension, app } = await installPackage("moved-feeds");
    const agentId = crypto.randomUUID();
    const failedBindings = [
      { placeholder: "[REDACTED:MAIL]", allowedHosts: ["mail.example.com"], reason: "expired" },
    ];
    const userConfig = { CRM_TOKEN: { value: "crm-token-value", isSecret: true } };
    const binding = (configKey: string, value: string) => ({
      configKey,
      allowedHosts: ["a.b"],
      headerTemplate: `Authorization: Bearer [REDACTED:${configKey}]`,
      scope: "agent" as const,
      scopeId: agentId,
      active: true,
      authKind: "config" as const,
      placeholder: `[REDACTED:${configKey}]`,
      value,
    });
    const crm = binding("CRM_TOKEN", "crm-token-value");
    const agentFsKey = "agent-fs-key-value";
    const http = {
      slug: "crm",
      kind: "graphql" as const,
      baseUrl: "https://a.b",
      credential: null,
    };
    const broker = spyOn(
      credentialBroker,
      "buildScriptCredentialBindingsWithFailures",
    ).mockResolvedValue({
      egressSecrets: [binding("AGENT_FS_API_KEY", agentFsKey), crm],
      failedBindings,
      userConfig: { ...userConfig, AGENT_FS_API_KEY: { value: agentFsKey, isSecret: true } },
    });
    const connections = spyOn(
      scriptConnections,
      "getScriptApiConnectionDescriptors",
    ).mockResolvedValue([http, { slug: "db", kind: "sql", connectionId: "c1" }]);
    const runScript = spyOn(scriptLoader, "runScript").mockResolvedValue(scriptOutput(RECORDS));
    try {
      expect(await action(app)).toMatchObject({ status: 200 });
      expect(runScript.mock.calls[0]?.[0]).toMatchObject({ userConfig: {}, apiConnections: [] });
      expect(broker).not.toHaveBeenCalled();

      await setExtensionState(extension.id, { agentId });
      expect(await action(app)).toMatchObject({ status: 200 });
      expect(broker).toHaveBeenCalledWith({ agentId });
      const input = runScript.mock.calls[1]?.[0];
      expect(input).toMatchObject({ agentId: "", failedBindings, mcpConnections: [] });
      // agent-fs is left out, and so is its key.
      expect(input?.userConfig).toEqual(userConfig);
      expect(input?.egressSecrets).toEqual([crm]);
      expect(input?.apiConnections).toEqual([http]);

      broker.mockRejectedValue(new Error("cannot read the config"));
      await expect(action(app)).rejects.toThrow("cannot read the config");
      expect(runScript).toHaveBeenCalledTimes(2);
    } finally {
      broker.mockRestore();
      connections.mockRestore();
      runScript.mockRestore();
    }
  });
});
