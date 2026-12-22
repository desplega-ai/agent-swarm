/**
 * A schedule or workflow that leaves the management of a principal-mode extension runs as
 * whoever took it over, never with the operator key because it has no creator
 * (`takeOverAsset` in src/be/extensions/assets.ts). The installation writes both with no
 * creator. An agent that detaches, uninstalls or upgrades becomes the creator of each one that
 * leaves management. A person or the operator key leaves it creator-less, the same as an asset
 * that a person makes in the dashboard.
 *
 * The script runner is stubbed: it records the bearer that each run presents, while the run
 * still holds it. Runs on SQLite, and on Postgres under STORAGE_TX_REPLAY when
 * STORAGE_TEST_POSTGRES_URL is set, as in `bun run test:storage:postgres`.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { sql } from "@desplega/storage";
import {
  createAgent,
  createScheduledTask,
  getScheduledTaskById,
  getScheduledTaskByName,
  getWorkflow,
  listWorkflows,
  setScheduledTaskCreator,
  updateScheduledTask,
  updateWorkflow,
} from "../be/db";
import { detachAsset } from "../be/resources/asset-detach";
import { getScript } from "../be/scripts/db";
import { setScriptEmbeddingProviderForTests } from "../be/scripts/embeddings";
import { getStorage } from "../be/storage";
import { resolveSessionToken } from "../be/users";
import {
  activateVersion,
  enableExtension,
  installExtensionWithAssets,
  stopExtensionRuntime,
  uninstallExtension,
} from "../extensions/lifecycle";
import { extensionCredentialBinding } from "../extensions/principal";
import type { RbacPrincipal } from "../rbac";
import { dispatchScheduleTarget } from "../scheduler/scheduler";
import * as scriptLoader from "../scripts-runtime/loader";
import type { ExtensionManifest, ScheduledTask, Workflow } from "../types";
import { getApiKey } from "../utils/api-key";
import { initWorkflows, stopRetryPoller } from "../workflows";
import { postgres, sqlite } from "./resource-test-helpers";

const HOOKS = `import type { SwarmExtension } from "swarm-extension";
const extension: SwarmExtension = () => {};
export default extension;
`;
const SCRIPT =
  "export default async function collect(args: any) {\n  return { ok: true, args };\n}\n";
const WORKFLOW = `name: digest-report
description: Collect on demand
definition:
  nodes:
    - id: collect
      type: swarm-script
      config:
        scriptName: digest-collect
        scope: global
`;

function bundle(opts: { version?: string; schedule?: boolean; args?: number } = {}): {
  manifest: ExtensionManifest;
  files: Record<string, string>;
} {
  return {
    manifest: {
      name: "digest",
      description: "Digest",
      version: opts.version ?? "1.0.0",
      runtime: "api",
      assets: {
        hooks: "hooks.ts",
        scripts: [{ name: "digest-collect", file: "scripts/collect.ts", description: "Collect" }],
        ...(opts.schedule === false
          ? {}
          : {
              schedules: [
                {
                  name: "digest-daily",
                  script: "digest-collect",
                  cronExpression: "0 9 * * *",
                  args: { hours: opts.args ?? 24 },
                },
              ],
            }),
        workflows: [{ file: "workflows/report.yaml" }],
      },
    },
    files: {
      "hooks.ts": HOOKS,
      "scripts/collect.ts": SCRIPT,
      "workflows/report.yaml": WORKFLOW,
    },
  };
}

let workerId: string;
let leadId: string;
const OPERATOR: RbacPrincipal = { kind: "operator" };
// An admin user: only a role that grants all holds `extension.asset.detach`.
const USER: RbacPrincipal = {
  kind: "user",
  userId: "takeover-user",
  grant: { grantsAll: true, verbs: new Set() },
};
const worker = (): RbacPrincipal => ({ kind: "agent", agentId: workerId, isLead: false });

/** The worker installs the catalog-style bundle, as `POST /api/extensions/install` does. */
async function installAsWorker(opts: Parameters<typeof bundle>[0] = {}, activate = false) {
  return await installExtensionWithAssets({
    ...bundle(opts),
    agentId: workerId,
    activate,
    ownerOnly: workerId,
  });
}

async function schedule(): Promise<ScheduledTask> {
  return (await getScheduledTaskByName("digest-daily"))!;
}

async function workflow(): Promise<Workflow> {
  return (await listWorkflows()).find((w) => w.name === "digest-report")!;
}

async function scriptId(): Promise<string> {
  return (await getScript({ name: "digest-collect", scope: "global" }))!.id;
}

async function detach(principal: RbacPrincipal, kind: "schedule" | "workflow" | "script") {
  const id =
    kind === "schedule"
      ? (await schedule()).id
      : kind === "workflow"
        ? (await workflow()).id
        : await scriptId();
  const agentId = principal.kind === "agent" ? principal.agentId : null;
  const result = await detachAsset(principal, kind, id, { userId: null, agentId });
  expect(result.detached).toBe(true);
}

/** Who a script run acted as, read from its bearer while the run held it. */
type RunIdentity = { agentId: string; bearer: "agent" | "extension" | "operator"; as?: string };

/** Run `fire` with the script runner stubbed, and return the identity of each script run. */
async function runs(fire: () => Promise<unknown>): Promise<RunIdentity[]> {
  const seen: RunIdentity[] = [];
  const runner = spyOn(scriptLoader, "runScript").mockImplementation(async (input) => {
    const bearer = input.apiKey ?? null;
    const extension = await extensionCredentialBinding(bearer);
    const session = bearer && !extension ? await resolveSessionToken(bearer) : null;
    seen.push(
      extension
        ? { agentId: input.agentId, bearer: "extension", as: extension.extensionId }
        : session?.kind === "agent"
          ? { agentId: input.agentId, bearer: "agent", as: session.agentId }
          : // No bearer: the loader falls back to the swarm API key.
            { agentId: input.agentId, bearer: bearer === null ? "operator" : "agent" },
    );
    expect(bearer).not.toBe(getApiKey() || "never-the-key");
    return {
      result: { ok: true },
      stdout: "",
      stderr: "",
      truncated: { stdout: false, stderr: false },
      durationMs: 1,
      exitCode: 0,
    } as Awaited<ReturnType<typeof scriptLoader.runScript>>;
  });
  try {
    await fire();
  } finally {
    runner.mockRestore();
  }
  return seen;
}

/** A schedule that a person made in the dashboard, firing the extension's workflow. */
async function personScheduleFor(workflowId: string): Promise<ScheduledTask> {
  return await createScheduledTask({
    name: `digest-report-fire-${crypto.randomUUID().slice(0, 8)}`,
    cronExpression: "0 0 1 1 *",
    targetType: "workflow",
    workflowId,
  });
}

/** The state of the extension's tracking row of `kind`, or null without one. */
async function rowState(kind: string): Promise<string | null> {
  const row = await getStorage().executor.get<{ state: string }>(
    sql`SELECT state FROM extension_assets WHERE kind = ${kind}`,
  );
  return row?.state ?? null;
}

for (const engine of [sqlite(), postgres()])
  describe.skipIf(engine.skip)(
    `a principal-mode extension's schedule or workflow that leaves management, on ${engine.name}`,
    () => {
      beforeAll(async () => {
        await engine.open();
        await initWorkflows();
        setScriptEmbeddingProviderForTests({
          name: "test/noop-extension-asset-takeover",
          dimensions: 1,
          async embed() {
            return null;
          },
          async embedBatch(texts: string[]) {
            return texts.map(() => null);
          },
        });
        workerId = (await createAgent({ name: "takeover-worker", isLead: false, status: "idle" }))
          .id;
        leadId = (await createAgent({ name: "takeover-lead", isLead: true, status: "idle" })).id;
      }, 60_000);

      afterAll(async () => {
        await stopExtensionRuntime();
        stopRetryPoller();
        setScriptEmbeddingProviderForTests(null);
        await engine.close();
      });

      beforeEach(async () => {
        await stopExtensionRuntime();
        const { executor } = getStorage();
        await executor.run(sql`DELETE FROM extensions`);
        await executor.run(sql`DELETE FROM scheduled_tasks`);
        await executor.run(sql`DELETE FROM scripts`);
        await executor.run(sql`DELETE FROM workflows`);
      });

      test("a worker that detaches the schedule and its script becomes its creator, and a fire runs as the worker", async () => {
        const { extension } = await installAsWorker();
        expect(extension).toMatchObject({ identityMode: "principal", createdByAgentId: workerId });
        expect((await schedule()).createdByAgentId).toBeUndefined();
        await enableExtension(extension.id);

        // Managed: the fire runs as the extension, and the install records no creator.
        expect(await runs(async () => dispatchScheduleTarget(await schedule()))).toEqual([
          { agentId: "", bearer: "extension", as: extension.id },
        ]);

        await detach(worker(), "schedule");
        await detach(worker(), "script");
        expect((await schedule()).createdByAgentId).toBe(workerId);

        // Detached: a token bound to the worker, never the operator key.
        expect(await runs(async () => dispatchScheduleTarget(await schedule()))).toEqual([
          { agentId: workerId, bearer: "agent", as: workerId },
        ]);
        const recorded = await getStorage().executor.query<{ agentId: string }>(
          sql`SELECT "agentId" FROM script_runs WHERE "scheduleId" = ${(await schedule()).id}`,
        );
        expect(recorded.map((run) => run.agentId).sort()).toEqual(
          [`extension:${extension.id}@1`, workerId].sort(),
        );
      });

      test("a worker that detaches the workflow and its script becomes its creator, and an agentless run uses the worker", async () => {
        const { extension } = await installAsWorker({ schedule: false });
        await enableExtension(extension.id);
        expect((await workflow()).createdByAgentId).toBeUndefined();

        await detach(worker(), "workflow");
        await detach(worker(), "script");
        expect((await workflow()).createdByAgentId).toBe(workerId);

        // A schedule that a person made starts the run, so no agent triggers it.
        const fire = await personScheduleFor((await workflow()).id);
        expect(await runs(() => dispatchScheduleTarget(fire))).toEqual([
          { agentId: workerId, bearer: "agent", as: workerId },
        ]);
      });

      test.each([
        ["the operator key", OPERATOR],
        ["a user", USER],
      ])("%s that detaches leaves them creator-less, as before", async (_label, principal) => {
        const { extension } = await installAsWorker();
        await enableExtension(extension.id);
        await detach(principal, "schedule");
        await detach(principal, "workflow");
        await detach(principal, "script");
        expect((await schedule()).createdByAgentId).toBeUndefined();
        expect((await workflow()).createdByAgentId).toBeUndefined();

        // The same as a schedule or workflow a person makes in the dashboard: the operator key.
        expect(await runs(async () => dispatchScheduleTarget(await schedule()))).toEqual([
          { agentId: "schedule", bearer: "operator" },
        ]);
        const fire = await personScheduleFor((await workflow()).id);
        expect(await runs(() => dispatchScheduleTarget(fire))).toEqual([
          { agentId: "workflow", bearer: "operator" },
        ]);
      });

      test("a detach keeps a creator that the asset already has", async () => {
        await installAsWorker();
        await setScheduledTaskCreator((await schedule()).id, leadId);
        await detach(worker(), "schedule");
        expect((await schedule()).createdByAgentId).toBe(leadId);
      });

      test("a second detach changes nothing", async () => {
        await installAsWorker();
        await detach(OPERATOR, "schedule");
        const again = await detachAsset(worker(), "schedule", (await schedule()).id, {
          userId: null,
          agentId: workerId,
        });
        expect(again.detached).toBe(false);
        expect((await schedule()).createdByAgentId).toBeUndefined();
      });

      test("an agent that uninstalls keeps each changed schedule and workflow as its own", async () => {
        const { extension } = await installAsWorker();
        // Operator settings only: the lock allows them, and uninstall keeps the assets.
        await updateScheduledTask((await schedule()).id, { cronExpression: "30 7 * * *" });
        await updateWorkflow((await workflow()).id, { description: "Operator description" });
        const scheduleId = (await schedule()).id;
        const workflowId = (await workflow()).id;

        expect(
          await uninstallExtension(extension.id, { ownerOnly: workerId, agentId: workerId }),
        ).toEqual({
          deleted: [{ kind: "script", name: "digest-collect" }],
          detached: [
            { kind: "schedule", name: "digest-daily" },
            { kind: "workflow", name: "digest-report" },
          ],
        });
        expect((await getScheduledTaskById(scheduleId))?.createdByAgentId).toBe(workerId);
        expect((await getWorkflow(workflowId))?.createdByAgentId).toBe(workerId);
      });

      test("an uninstall by a person or the operator key leaves them creator-less", async () => {
        const { extension } = await installAsWorker();
        await updateScheduledTask((await schedule()).id, { cronExpression: "30 7 * * *" });
        await updateWorkflow((await workflow()).id, { description: "Operator description" });
        const scheduleId = (await schedule()).id;
        const workflowId = (await workflow()).id;

        await uninstallExtension(extension.id);
        expect((await getScheduledTaskById(scheduleId))?.createdByAgentId).toBeUndefined();
        expect((await getWorkflow(workflowId))?.createdByAgentId).toBeUndefined();
      });

      test("an uninstall leaves a detached asset with the creator its detach gave it", async () => {
        const { extension } = await installAsWorker();
        await detach(OPERATOR, "schedule");
        const scheduleId = (await schedule()).id;
        await uninstallExtension(extension.id, { agentId: workerId });
        expect((await getScheduledTaskById(scheduleId))?.createdByAgentId).toBeUndefined();
      });

      test("an upgrade by an agent that finds an edit hands the replaced schedule to that agent", async () => {
        await installAsWorker();
        // An edit from before the lock (an older release, a direct database write).
        await updateScheduledTask((await schedule()).id, { scriptArgs: { hours: 1 } });

        const upgraded = await installAsWorker({ version: "2.0.0", args: 48 }, true);
        expect(upgraded.assets?.skipped).toEqual([{ kind: "schedule", name: "digest-daily" }]);
        expect(await rowState("schedule")).toBe("replaced");
        expect((await schedule()).createdByAgentId).toBe(workerId);
      });

      test("an upgrade by a person that finds an edit leaves the replaced schedule creator-less", async () => {
        await installAsWorker();
        await updateScheduledTask((await schedule()).id, { scriptArgs: { hours: 1 } });
        const upgraded = await installExtensionWithAssets({
          ...bundle({ version: "2.0.0", args: 48 }),
          activate: true,
        });
        expect(upgraded.assets?.skipped).toEqual([{ kind: "schedule", name: "digest-daily" }]);
        expect((await schedule()).createdByAgentId).toBeUndefined();
      });

      test("an activation by an agent that drops a changed schedule hands it to that agent", async () => {
        const { extension } = await installAsWorker();
        await updateScheduledTask((await schedule()).id, { cronExpression: "30 7 * * *" });
        await installAsWorker({ version: "2.0.0", schedule: false });

        await activateVersion(extension.id, 2, { agentId: leadId });
        expect((await schedule()).createdByAgentId).toBe(leadId);
        expect(await rowState("schedule")).toBeNull();
      });
    },
  );
