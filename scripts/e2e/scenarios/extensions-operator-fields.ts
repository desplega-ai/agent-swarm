import { sql } from "../db";
import { asRecord, asRecords, asString, expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { registerWorker } from "./slack-helpers";
import { triggerWorkflow, waitForRun } from "./workflow-helpers";

/**
 * An operator setting is not a user edit, and an upgrade merges operator settings per
 * field. An inline extension ships a script, a schedule and a workflow. The operator
 * changes the schedule cron and the workflow cooldown, and removes one workflow input key.
 *
 * Version 2 changes package content and some operator fields. A field the operator did not
 * change takes the version 2 value (workflow description, an input value). A field the
 * operator changed keeps its value. The schedule timing is one setting: the version 2
 * timezone does not move the operator's cron. A new input key is added, and the removed
 * key stays removed. The assets stay managed. Activating version 1 again (the old values
 * now come from the newer version 2) moves the untouched fields back and keeps the
 * operator's.
 *
 * Then a user detaches the schedule (the managed lock refuses a package edit before that)
 * and edits its script args. Version 3 keeps that edit, and the schedule row stays
 * replaced. Uninstall deletes only the asset that is
 * unchanged in every field, and keeps the replaced schedule and the workflow whose
 * cooldown the operator changed. A second installation shows that any other setting
 * (schedule target worker, workflow params, script key) also keeps its asset on uninstall.
 *
 * Two more installations ship `input: {}` in both versions. An untouched workflow keeps the
 * empty map through the upgrade, so uninstall deletes it and the same name installs again.
 * A workflow whose input the operator cleared keeps it cleared through the upgrade, so
 * uninstall detaches it and keeps its run history.
 */

// Early on 1 January: never due while the suite runs.
const CRON_V1 = "0 3 1 1 *";
const CRON_V2 = "0 5 1 1 *";
const OPERATOR_CRON = "0 4 1 1 *";

const HOOKS = `import type { SwarmExtension } from "swarm-extension";
const extension: SwarmExtension = () => {};
export default extension;
`;
const SCRIPT =
  "export default async function collect(args: { hours?: number }) {\n  return { hours: args.hours ?? 0 };\n}\n";

type Json = Record<string, unknown>;

type Version = {
  version: string;
  hours: number;
  cron: string;
  timezone: string;
  label: string;
  description: string;
  cooldownHours: number;
  input: Record<string, string>;
};

/** A workflow input with no keys: the YAML ships `input: {}`. */
const NO_INPUT: Record<string, string> = {};

const V1: Version = {
  version: "1.0.0",
  hours: 24,
  cron: CRON_V1,
  timezone: "UTC",
  label: "Collect",
  description: "Collect on demand",
  cooldownHours: 1,
  input: { channel: "C-default", region: "eu" },
};

const V2: Version = {
  version: "2.0.0",
  hours: 48,
  cron: CRON_V2,
  timezone: "Europe/Madrid",
  label: "Collect v2",
  description: "Collect v2",
  cooldownHours: 3,
  input: { channel: "C-v2", region: "us", limit: "10" },
};

function bundle(name: string, v: Version) {
  const input = Object.entries(v.input)
    .map(([key, value]) => `  ${key}: "${value}"\n`)
    .join("");
  return {
    manifest: {
      name,
      description: "Operator-field probe",
      version: v.version,
      runtime: "api",
      assets: {
        hooks: "hooks.ts",
        scripts: [{ name: `${name}-collect`, file: "scripts/collect.ts", description: "Collect" }],
        schedules: [
          {
            name: `${name}-daily`,
            description: "Daily collect",
            script: `${name}-collect`,
            cronExpression: v.cron,
            timezone: v.timezone,
            args: { hours: v.hours },
          },
        ],
        workflows: [{ file: "workflows/report.yaml" }],
      },
    },
    files: {
      "hooks.ts": HOOKS,
      "scripts/collect.ts": SCRIPT,
      "workflows/report.yaml": `name: ${name}-report
description: ${v.description}
cooldown:
  hours: ${v.cooldownHours}
input:${input ? `\n${input}` : " {}\n"}definition:
  nodes:
    - id: collect
      type: swarm-script
      label: ${v.label}
      config:
        scriptName: ${name}-collect
        scope: global
`,
    },
  };
}

async function install(ctx: ScenarioContext, body: Json, label: string): Promise<Json> {
  const send = () => ctx.api("POST", "/api/extensions/install", { body });
  // The config write reloads the API's env on a short debounce: retry until inline install lands.
  let installed = await send();
  const deadline = Date.now() + 15_000;
  while (
    installed.status === 400 &&
    asRecord(installed.json).error === "inline_install_disabled" &&
    Date.now() < deadline
  ) {
    await Bun.sleep(500);
    installed = await send();
  }
  expectStatus(installed, [200], label);
  return asRecord(asRecord(installed.json).extension);
}

const json = (value: unknown) => JSON.stringify(value);

export const extensionsOperatorFields: Scenario = {
  name: "extensions-operator-fields",
  order: 663,
  async run(ctx) {
    const name = `e2e-opf-${ctx.nonce}`.toLowerCase().replace(/[^a-z0-9-]/g, "");
    let extensionId: string | undefined;
    let configId: string | undefined;
    let scheduleId: string | undefined;
    let workflowId: string | undefined;
    let secondId: string | undefined;
    let otherSchedule: string | undefined;
    let otherWorkflow: string | undefined;
    let otherScriptName: string | undefined;
    // The empty-input installations: the one still installed, and the workflows uninstall kept.
    let emptyId: string | undefined;
    const emptyWorkflows: string[] = [];

    const states = () =>
      Object.fromEntries(
        ctx.db
          .query<{ kind: string; state: string }>(
            sql`SELECT kind, state FROM extension_assets WHERE "extensionId" = ${extensionId ?? ""} ORDER BY kind`,
          )
          .map((row) => [row.kind, row.state]),
      );
    const expectStates = (want: Json, label: string) =>
      expect(json(states()) === json(want), `${label}: asset states ${json(states())}`);
    const readSchedule = async () => {
      const response = await ctx.api("GET", `/api/schedules/${scheduleId}`);
      expectStatus(response, [200], "read the extension schedule");
      return asRecord(response.json);
    };
    const readWorkflow = async (id = workflowId) => {
      const response = await ctx.api("GET", `/api/workflows/${id}`);
      expectStatus(response, [200], "read the extension workflow");
      return asRecord(response.json);
    };
    const activate = async (version: number, id = extensionId) => {
      const response = await ctx.api("POST", `/api/extensions/${id}/activate-version`, {
        body: { version },
      });
      expectStatus(response, [200], `activate version ${version}`);
    };
    const expectSchedule = async (want: Json, label: string) => {
      const schedule = await readSchedule();
      const got = {
        scriptArgs: schedule.scriptArgs,
        cronExpression: schedule.cronExpression,
        timezone: schedule.timezone,
      };
      expect(json(got) === json(want), `${label}: schedule ${json(got)}`);
    };
    const expectWorkflow = async (want: Json, label: string, id = workflowId) => {
      const flow = await readWorkflow(id);
      const nodes = asRecord(flow.definition).nodes;
      const got = {
        label: Array.isArray(nodes) ? asRecord(nodes[0]).label : undefined,
        description: flow.description,
        cooldown: flow.cooldown,
        // The API omits a null input.
        input: flow.input ?? null,
      };
      expect(json(got) === json(want), `${label}: workflow ${json(got)}`);
    };

    try {
      // The boot conversion ran on this database and recorded its marker.
      const marker = ctx.db.get<{ seededHash: string }>(
        sql`SELECT "seededHash" FROM seed_state WHERE kind = 'maintenance' AND key = 'extension-asset-hash-v2'`,
      );
      expect(marker?.seededHash === "complete", "the boot conversion marker is not complete");

      const flag = await ctx.api("PUT", "/api/config", {
        body: {
          scope: "global",
          key: "EXTENSION_ALLOW_INLINE_INSTALL",
          value: "true",
          isSecret: false,
        },
      });
      expectStatus(flag, [200, 201], "allow inline extension install");
      configId = String(asRecord(flag.json).id ?? "");

      const v1 = await install(ctx, bundle(name, V1), "install version 1");
      extensionId = asString(v1.id, "extension id");
      expectStates(
        { schedule: "managed", script: "managed", workflow: "managed" },
        "version 1 install",
      );
      scheduleId = asString(
        ctx.db.get<{ id: string }>(
          sql`SELECT id FROM scheduled_tasks WHERE name = ${`${name}-daily`}`,
        )?.id,
        "schedule id",
      );
      workflowId = asString(
        ctx.db.get<{ id: string }>(sql`SELECT id FROM workflows WHERE name = ${`${name}-report`}`)
          ?.id,
        "workflow id",
      );

      // Operator settings: the cron, the cooldown, and one input key removed.
      expectStatus(
        await ctx.api("PUT", `/api/schedules/${scheduleId}`, {
          body: { cronExpression: OPERATOR_CRON },
        }),
        [200],
        "operator changes the schedule cron",
      );
      expectStatus(
        await ctx.api("PUT", `/api/workflows/${workflowId}`, {
          body: { cooldown: { hours: 2 }, input: { channel: "C-default" } },
        }),
        [200],
        "operator changes the workflow cooldown and removes an input key",
      );

      const v2 = await install(ctx, bundle(name, V2), "install version 2");
      expect(v2.version === 2, `version 2 install stored version ${String(v2.version)}`);
      await activate(2);
      await expectSchedule(
        { scriptArgs: { hours: 48 }, cronExpression: OPERATOR_CRON, timezone: "UTC" },
        "version 2",
      );
      await expectWorkflow(
        {
          label: "Collect v2",
          description: "Collect v2",
          cooldown: { hours: 2 },
          input: { channel: "C-v2", limit: "10" },
        },
        "version 2",
      );
      expectStates(
        { schedule: "managed", script: "managed", workflow: "managed" },
        "operator settings after version 2",
      );

      // Rollback: the previous values now come from the newer version 2.
      await activate(1);
      await expectSchedule(
        { scriptArgs: { hours: 24 }, cronExpression: OPERATOR_CRON, timezone: "UTC" },
        "rollback to version 1",
      );
      await expectWorkflow(
        {
          label: "Collect",
          description: "Collect on demand",
          cooldown: { hours: 2 },
          input: { channel: "C-default" },
        },
        "rollback to version 1",
      );
      expectStates(
        { schedule: "managed", script: "managed", workflow: "managed" },
        "after the rollback",
      );

      // A user detaches the schedule and edits package content. Version 3 keeps the edit.
      expectStatus(
        await ctx.api("PUT", `/api/schedules/${scheduleId}`, {
          body: { scriptArgs: { hours: 1 } },
        }),
        [409],
        "the lock refuses a schedule args edit",
      );
      expectStatus(
        await ctx.api("POST", `/api/assets/schedule/${scheduleId}/detach`),
        [200],
        "user detaches the schedule",
      );
      expectStatus(
        await ctx.api("PUT", `/api/schedules/${scheduleId}`, {
          body: { scriptArgs: { hours: 1 } },
        }),
        [200],
        "user edits the schedule args",
      );
      await install(ctx, bundle(name, { ...V2, version: "3.0.0", hours: 72 }), "install version 3");
      await activate(3);
      const kept = await readSchedule();
      expect(
        json(kept.scriptArgs) === json({ hours: 1 }),
        `version 3 overwrote the user's schedule args: ${json(kept.scriptArgs)}`,
      );
      expectStates(
        { schedule: "replaced", script: "managed", workflow: "managed" },
        "after the user edit",
      );

      // Only the asset unchanged in every field is deleted. Removal runs schedules before
      // workflows (a schedule can target a workflow of the package).
      const removed = await ctx.api("DELETE", `/api/extensions/${extensionId}`);
      expectStatus(removed, [200], "uninstall the extension");
      const assets = asRecord(asRecord(removed.json).assets);
      expect(
        json(assets) ===
          json({
            deleted: [{ kind: "script", name: `${name}-collect` }],
            detached: [
              { kind: "schedule", name: `${name}-daily` },
              { kind: "workflow", name: `${name}-report` },
            ],
          }),
        `uninstall did not keep the changed assets: ${json(assets)}`,
      );
      extensionId = undefined;
      expect((await readSchedule()).id === scheduleId, "uninstall deleted the replaced schedule");
      expect((await readWorkflow()).id === workflowId, "uninstall deleted the configured workflow");

      // Any setting keeps its asset on uninstall: target worker, params and key.
      const other = `e2e-opg-${ctx.nonce}`.toLowerCase().replace(/[^a-z0-9-]/g, "");
      const second = await install(ctx, bundle(other, V1), "install the second extension");
      secondId = asString(second.id, "second extension id");
      const idOf = (table: "scheduled_tasks" | "workflows" | "scripts", assetName: string) =>
        asString(
          ctx.db.get<{ id: string }>(
            table === "scheduled_tasks"
              ? sql`SELECT id FROM scheduled_tasks WHERE name = ${assetName}`
              : table === "workflows"
                ? sql`SELECT id FROM workflows WHERE name = ${assetName}`
                : sql`SELECT id FROM scripts WHERE name = ${assetName} AND scope = 'global'`,
          )?.id,
          `${table} ${assetName} id`,
        );
      otherSchedule = idOf("scheduled_tasks", `${other}-daily`);
      otherWorkflow = idOf("workflows", `${other}-report`);
      const otherScript = idOf("scripts", `${other}-collect`);
      const workerId = await registerWorker(ctx, `e2e-opf-worker-${ctx.nonce}`);
      expectStatus(
        await ctx.api("PUT", `/api/schedules/${otherSchedule}`, {
          body: { targetAgentId: workerId },
        }),
        [200],
        "operator sets the schedule target worker",
      );
      expectStatus(
        await ctx.api("PUT", `/api/workflows/${otherWorkflow}`, {
          body: { params: { region: "eu" } },
        }),
        [200],
        "operator sets the workflow params",
      );
      expectStatus(
        await ctx.api("PATCH", `/api/assets/script/${otherScript}/key`, {
          body: { key: `shared/${other}/` },
        }),
        [200],
        "operator moves the script key",
      );
      const removedSecond = await ctx.api("DELETE", `/api/extensions/${secondId}`);
      expectStatus(removedSecond, [200], "uninstall the second extension");
      secondId = undefined;
      const secondAssets = asRecord(asRecord(removedSecond.json).assets);
      expect(
        json(secondAssets) ===
          json({
            deleted: [],
            detached: [
              { kind: "schedule", name: `${other}-daily` },
              { kind: "workflow", name: `${other}-report` },
              { kind: "script", name: `${other}-collect` },
            ],
          }),
        `uninstall deleted a configured asset: ${json(secondAssets)}`,
      );
      otherScriptName = `${other}-collect`;

      // Both versions ship `input: {}`, and nobody changes the workflow.
      const emptyV1 = { ...V1, input: NO_INPUT };
      const emptyV2 = { ...V2, input: NO_INPUT };
      const v1Flow = { label: "Collect", description: "Collect on demand", cooldown: { hours: 1 } };
      const v2Flow = { label: "Collect v2", description: "Collect v2", cooldown: { hours: 3 } };
      const untouched = `e2e-ope-${ctx.nonce}`.toLowerCase().replace(/[^a-z0-9-]/g, "");
      emptyId = asString(
        (
          await install(
            ctx,
            bundle(untouched, emptyV1),
            "install the untouched empty-input extension",
          )
        ).id,
        "untouched extension id",
      );
      const untouchedFlow = idOf("workflows", `${untouched}-report`);
      await expectWorkflow(
        { ...v1Flow, input: {} },
        "untouched empty input, version 1",
        untouchedFlow,
      );
      await install(ctx, bundle(untouched, emptyV2), "install the untouched version 2");
      await activate(2, emptyId);
      await expectWorkflow(
        { ...v2Flow, input: {} },
        "untouched empty input, version 2",
        untouchedFlow,
      );
      const removedUntouched = await ctx.api("DELETE", `/api/extensions/${emptyId}`);
      expectStatus(removedUntouched, [200], "uninstall the untouched empty-input extension");
      emptyId = undefined;
      const untouchedAssets = asRecord(asRecord(removedUntouched.json).assets);
      expect(
        json(untouchedAssets.detached) === json([]),
        `uninstall kept an untouched empty-input asset: ${json(untouchedAssets)}`,
      );
      expectStatus(
        await ctx.api("GET", `/api/workflows/${untouchedFlow}`),
        [404],
        "uninstall deleted the untouched empty-input workflow",
      );
      emptyId = asString(
        (await install(ctx, bundle(untouched, emptyV1), "install the untouched extension again"))
          .id,
        "reinstalled extension id",
      );
      const reinstalledFlow = idOf("workflows", `${untouched}-report`);
      await expectWorkflow({ ...v1Flow, input: {} }, "reinstalled empty input", reinstalledFlow);
      expectStatus(
        await ctx.api("DELETE", `/api/extensions/${emptyId}`),
        [200],
        "uninstall the reinstalled extension",
      );
      emptyId = undefined;

      // Both versions ship `input: {}`, the workflow runs once, and the operator clears the input.
      const cleared = `e2e-opc-${ctx.nonce}`.toLowerCase().replace(/[^a-z0-9-]/g, "");
      emptyId = asString(
        (await install(ctx, bundle(cleared, emptyV1), "install the cleared-input extension")).id,
        "cleared extension id",
      );
      const clearedFlow = idOf("workflows", `${cleared}-report`);
      emptyWorkflows.push(clearedFlow);
      // An enabled extension enables its workflow, so the workflow can run.
      expectStatus(
        await ctx.api("POST", `/api/extensions/${emptyId}/enable`),
        [200],
        "enable the cleared-input extension",
      );
      const { runId } = await triggerWorkflow(ctx, clearedFlow);
      await waitForRun(ctx, runId, "completed", 30_000, "cleared-input workflow run");
      expectStatus(
        await ctx.api("PUT", `/api/workflows/${clearedFlow}`, { body: { input: null } }),
        [200],
        "operator clears the workflow input",
      );
      await install(ctx, bundle(cleared, emptyV2), "install the cleared-input version 2");
      await activate(2, emptyId);
      await expectWorkflow({ ...v2Flow, input: null }, "cleared input, version 2", clearedFlow);
      expectStatus(
        await ctx.api("POST", `/api/extensions/${emptyId}/disable`),
        [200],
        "disable the cleared-input extension",
      );
      const removedCleared = await ctx.api("DELETE", `/api/extensions/${emptyId}`);
      expectStatus(removedCleared, [200], "uninstall the cleared-input extension");
      emptyId = undefined;
      const clearedAssets = asRecord(asRecord(removedCleared.json).assets);
      expect(
        json(clearedAssets.detached) === json([{ kind: "workflow", name: `${cleared}-report` }]),
        `uninstall did not keep the cleared-input workflow: ${json(clearedAssets)}`,
      );
      await expectWorkflow({ ...v2Flow, input: null }, "cleared input, uninstalled", clearedFlow);
      const runs = await ctx.api("GET", `/api/workflows/${clearedFlow}/runs`);
      expectStatus(runs, [200], "list the kept workflow's runs");
      expect(
        asRecords(runs.json, "runs").some((run) => run.id === runId),
        `uninstall lost the kept workflow's run history: ${json(runs.json)}`,
      );
    } finally {
      if (extensionId) {
        await ctx.api("POST", `/api/extensions/${extensionId}/disable`);
        await ctx.api("DELETE", `/api/extensions/${extensionId}`);
      }
      if (secondId) await ctx.api("DELETE", `/api/extensions/${secondId}`);
      if (emptyId) {
        await ctx.api("POST", `/api/extensions/${emptyId}/disable`);
        await ctx.api("DELETE", `/api/extensions/${emptyId}`);
      }
      for (const id of [scheduleId, otherSchedule])
        if (id) await ctx.api("DELETE", `/api/schedules/${id}`);
      for (const id of [workflowId, otherWorkflow, ...emptyWorkflows])
        if (id) await ctx.api("DELETE", `/api/workflows/${id}`);
      if (otherScriptName) await ctx.api("DELETE", `/api/scripts/${otherScriptName}?scope=global`);
      if (configId) await ctx.api("DELETE", `/api/config/${configId}`);
    }
  },
};
