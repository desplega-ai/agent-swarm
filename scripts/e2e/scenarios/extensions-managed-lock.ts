import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "../db";
import {
  type ApiResponse,
  asRecord,
  asRecords,
  asString,
  expect,
  expectStatus,
  pollUntil,
} from "../http";
import type { Scenario, ScenarioContext } from "../run";
import {
  Cleanup,
  callTool,
  expectToolError,
  expectToolOk,
  registerLead,
  registerWorker,
  retireAgent,
} from "./platformb-helpers";

/**
 * The managed lock and the detach action. An inline extension ships a script, a schedule,
 * a workflow and a skill with a bundled file. Each read names the owning extension in
 * `managedBy`. A write that changes a package field, or a delete, gets 409
 * `managed_by_extension` over HTTP and the same reason over MCP, for every caller. The
 * message names the detach action. Operator settings (schedule cron and priority, workflow
 * cooldown, schedule tags, skill enablement, script key) save, the full dashboard edit-dialog
 * body included. The schedule `taskType` (a package field) and fields no package declares
 * (skill owner) are locked too.
 *
 * A worker that did not install the extension may not detach. A lead detaches the schedule
 * over MCP, and a second call changes nothing. Both are audited. After the detach the
 * schedule edits freely, extension enable and disable leave it alone, and version 2 skips
 * it while it still updates the managed workflow. A schedule that no extension owns edits
 * and deletes as before. Last, a file import with `onConflict: overwrite` skips the managed
 * workflow with a diagnostic and still imports its other workflow.
 */

// Early on 1 January: never due while the suite runs.
const CRON = "0 3 1 1 *";
const OPERATOR_CRON = "0 4 1 1 *";

const HOOKS = `import type { SwarmExtension } from "swarm-extension";
const extension: SwarmExtension = () => {};
export default extension;
`;
const SCRIPT =
  "export default async function collect(args: { hours?: number }) {\n  return { hours: args.hours ?? 0 };\n}\n";
const EDITED_SCRIPT =
  "export default async function collect(args: { hours?: number }) {\n  return { hours: (args.hours ?? 0) + 1 };\n}\n";

type Json = Record<string, unknown>;
const json = (value: unknown) => JSON.stringify(value);

function skillMd(name: string, body: string) {
  return `---\nname: ${name}-notes\ndescription: Notes\n---\n\n${body}\n`;
}

function bundle(name: string, version: string, hours: number, label: string) {
  return {
    manifest: {
      name,
      description: "Managed lock probe",
      version,
      runtime: "api",
      assets: {
        hooks: "hooks.ts",
        scripts: [{ name: `${name}-collect`, file: "scripts/collect.ts", description: "Collect" }],
        schedules: [
          {
            name: `${name}-daily`,
            description: "Daily collect",
            script: `${name}-collect`,
            cronExpression: CRON,
            args: { hours },
          },
        ],
        workflows: [{ file: "workflows/report.yaml" }],
        skills: [{ dir: "skills/notes" }],
      },
    },
    files: {
      "hooks.ts": HOOKS,
      "scripts/collect.ts": SCRIPT,
      "workflows/report.yaml": `name: ${name}-report
description: Report
definition:
  nodes:
    - id: collect
      type: swarm-script
      label: ${label}
      config:
        scriptName: ${name}-collect
        scope: global
`,
      "skills/notes/SKILL.md": skillMd(name, "# Notes"),
      "skills/notes/files/guide.md": "Guide\n",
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

export const extensionsManagedLock: Scenario = {
  name: "extensions-managed-lock",
  order: 664,
  async run(ctx) {
    const name = `e2e-mlk-${ctx.nonce}`.toLowerCase().replace(/[^a-z0-9-]/g, "");
    const cleanup = new Cleanup();
    const configIds: string[] = [];
    const scheduleIds: string[] = [];
    let extensionId: string | undefined;
    let leadId: string | undefined;
    let importDir: string | undefined;
    let importedFlow: string | undefined;
    let leadConn: Awaited<ReturnType<ScenarioContext["connectMcp"]>> | undefined;
    let workerConn: Awaited<ReturnType<ScenarioContext["connectMcp"]>> | undefined;
    cleanup.add("close MCP", async () => {
      await leadConn?.close();
      await workerConn?.close();
    });
    cleanup.add("uninstall the extension", async () => {
      if (!extensionId) return;
      await ctx.api("POST", `/api/extensions/${extensionId}/disable`);
      await ctx.api("DELETE", `/api/extensions/${extensionId}`);
    });
    cleanup.add("delete the kept assets", async () => {
      for (const id of scheduleIds) await ctx.api("DELETE", `/api/schedules/${id}`);
      for (const flowName of [`${name}-report`]) {
        const row = ctx.db.get<{ id: string }>(
          sql`SELECT id FROM workflows WHERE name = ${flowName}`,
        );
        if (row) await ctx.api("DELETE", `/api/workflows/${row.id}`);
      }
      if (importedFlow) await ctx.api("DELETE", `/api/workflows/${importedFlow}`);
      const skill = ctx.db.get<{ id: string }>(
        sql`SELECT id FROM skills WHERE name = ${`${name}-notes`}`,
      );
      if (skill) await ctx.api("DELETE", `/api/skills/${skill.id}`);
      if (leadId) {
        await ctx.api("DELETE", `/api/scripts/${name}-collect?scope=global`, { agentId: leadId });
      }
    });
    cleanup.add("delete config", async () => {
      for (const id of configIds) await ctx.api("DELETE", `/api/config/${id}`);
    });
    cleanup.add("retire lead", () => retireAgent(ctx, leadId));
    cleanup.add("remove the import dir", async () => {
      if (importDir) await rm(importDir, { recursive: true, force: true });
    });

    const idOf = (table: "scheduled_tasks" | "workflows" | "scripts" | "skills", n: string) =>
      asString(
        ctx.db.get<{ id: string }>(
          table === "scheduled_tasks"
            ? sql`SELECT id FROM scheduled_tasks WHERE name = ${n}`
            : table === "workflows"
              ? sql`SELECT id FROM workflows WHERE name = ${n}`
              : table === "scripts"
                ? sql`SELECT id FROM scripts WHERE name = ${n} AND scope = 'global'`
                : sql`SELECT id FROM skills WHERE name = ${n}`,
        )?.id,
        `${table} ${n} id`,
      );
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
    const managed = (state: "managed" | "replaced") => ({
      extensionId,
      extensionName: name,
      state,
    });
    const expectManagedBy = (value: unknown, want: unknown, label: string) =>
      expect(json(value) === json(want), `${label}: managedBy ${json(value)}`);
    const expectLocked = (response: ApiResponse, fields: string[], label: string) => {
      expectStatus(response, [409], label);
      const body = asRecord(response.json);
      const message = String(body.error);
      expect(
        body.code === "managed_by_extension" &&
          body.extensionId === extensionId &&
          body.extensionName === name &&
          json(body.fields) === json(fields),
        `${label}: refusal body ${response.text.slice(0, 400)}`,
      );
      expect(
        message.includes("/detach") &&
          message.includes("extension-asset-detach") &&
          !/fork/i.test(message),
        `${label}: the refusal does not name the detach action: ${message}`,
      );
    };
    const get = async (path: string, label: string) => {
      const response = await ctx.api("GET", path);
      expectStatus(response, [200], label);
      return asRecord(response.json);
    };
    const activate = async (version: number) => {
      expectStatus(
        await ctx.api("POST", `/api/extensions/${extensionId}/activate-version`, {
          body: { version },
        }),
        [200],
        `activate version ${version}`,
      );
    };

    await cleanup.around(async () => {
      const flag = await ctx.api("PUT", "/api/config", {
        body: {
          scope: "global",
          key: "EXTENSION_ALLOW_INLINE_INSTALL",
          value: "true",
          isSecret: false,
        },
      });
      expectStatus(flag, [200, 201], "allow inline extension install");
      configIds.push(asString(asRecord(flag.json).id, "config id"));
      const workerId = await registerWorker(ctx, `e2e-mlk-worker-${ctx.nonce}`);
      leadId = await registerLead(ctx, `e2e-mlk-lead-${ctx.nonce}`);
      leadConn = await ctx.connectMcp(leadId);
      workerConn = await ctx.connectMcp(workerId);

      extensionId = asString(
        (await install(ctx, bundle(name, "1.0.0", 24, "Collect"), "install version 1")).id,
        "extension id",
      );
      const scheduleId = idOf("scheduled_tasks", `${name}-daily`);
      scheduleIds.push(scheduleId);
      const workflowId = idOf("workflows", `${name}-report`);
      const scriptId = idOf("scripts", `${name}-collect`);
      const skillId = idOf("skills", `${name}-notes`);
      expectStates(
        { schedule: "managed", script: "managed", skill: "managed", workflow: "managed" },
        "version 1",
      );

      // ── managedBy on the reads of each kind ──
      const want = managed("managed");
      expectManagedBy(
        (await get(`/api/schedules/${scheduleId}`, "read the schedule")).managedBy,
        want,
        "schedule detail",
      );
      const scheduleList = asRecords(
        await get(`/api/schedules?name=${name}-daily`, "list schedules"),
        "schedules",
      );
      expectManagedBy(
        scheduleList.find((row) => row.id === scheduleId)?.managedBy,
        want,
        "schedule list",
      );
      // The dashboard's schedule list reads this route.
      const dashboardList = asRecords(
        await get(`/api/scheduled-tasks?name=${name}-daily&fields=slim`, "list scheduled tasks"),
        "scheduledTasks",
      );
      expectManagedBy(
        dashboardList.find((row) => row.id === scheduleId)?.managedBy,
        want,
        "scheduled-tasks list",
      );
      expectManagedBy(
        (await get(`/api/workflows/${workflowId}`, "read the workflow")).managedBy,
        want,
        "workflow detail",
      );
      const flows = await ctx.api("GET", `/api/workflows?q=${name}`);
      expectStatus(flows, [200], "list workflows");
      expectManagedBy(
        (flows.json as Json[]).find((row) => row.id === workflowId)?.managedBy,
        want,
        "workflow list",
      );
      expectManagedBy(
        asRecord((await get(`/api/scripts/${scriptId}`, "read the script")).script).managedBy,
        want,
        "script detail",
      );
      expectManagedBy(
        asRecords(await get("/api/scripts?scope=global", "list scripts"), "scripts").find(
          (row) => row.id === scriptId,
        )?.managedBy,
        want,
        "script list",
      );
      expectManagedBy(
        (await get(`/api/skills/${skillId}`, "read the skill")).managedBy,
        want,
        "skill detail",
      );
      expectManagedBy(
        asRecords(await get("/api/skills?scope=global", "list skills"), "skills").find(
          (row) => row.id === skillId,
        )?.managedBy,
        want,
        "skill list",
      );

      // A schedule that no extension owns has no managedBy.
      const foreign = await ctx.api("POST", "/api/schedules", {
        body: {
          name: `e2e-mlk-foreign-${ctx.nonce}`,
          cronExpression: CRON,
          targetType: "script",
          scriptName: `${name}-collect`,
          enabled: false,
        },
      });
      expectStatus(foreign, [200, 201], "create a schedule that no extension owns");
      const foreignId = asString(asRecord(foreign.json).id, "foreign schedule id");
      scheduleIds.push(foreignId);
      expect(
        !("managedBy" in (await get(`/api/schedules/${foreignId}`, "read the foreign schedule"))),
        "a schedule that no extension owns has managedBy",
      );

      // ── The lock refuses package edits and deletes, for every kind ──
      expectLocked(
        await ctx.api("PUT", `/api/schedules/${scheduleId}`, { body: { description: "Edited" } }),
        ["description"],
        "schedule description",
      );
      expectLocked(
        await ctx.api("PUT", `/api/schedules/${scheduleId}`, {
          body: { cronExpression: OPERATOR_CRON, scriptArgs: { hours: 1 } },
        }),
        ["scriptArgs"],
        "schedule cron and args together",
      );
      expect(
        (await get(`/api/schedules/${scheduleId}`, "read after the mixed edit")).cronExpression ===
          CRON,
        "a refused mixed edit changed the cron",
      );
      expectLocked(
        await ctx.api("PUT", `/api/schedules/${scheduleId}`, { body: { taskType: "report" } }),
        ["taskType"],
        "schedule taskType (a package field)",
      );
      expectLocked(await ctx.api("DELETE", `/api/schedules/${scheduleId}`), [], "schedule delete");

      const flow = await get(`/api/workflows/${workflowId}`, "read the workflow definition");
      const definition = asRecord(flow.definition);
      const editedDefinition = {
        ...definition,
        nodes: (definition.nodes as Json[]).map((node) => ({ ...node, label: "Edited" })),
      };
      expectLocked(
        await ctx.api("PUT", `/api/workflows/${workflowId}`, {
          body: { definition: editedDefinition },
        }),
        ["definition"],
        "workflow definition",
      );
      expectLocked(await ctx.api("DELETE", `/api/workflows/${workflowId}`), [], "workflow delete");

      expectLocked(
        await ctx.api("POST", "/api/scripts/upsert", {
          agentId: leadId,
          body: {
            name: `${name}-collect`,
            scope: "global",
            source: EDITED_SCRIPT,
            description: "Collect",
            intent: "Collect",
          },
        }),
        ["source"],
        "script source",
      );
      expectLocked(
        await ctx.api("DELETE", `/api/scripts/${name}-collect?scope=global`, { agentId: leadId }),
        [],
        "script delete",
      );

      expectLocked(
        await ctx.api("PUT", `/api/skills/${skillId}`, {
          body: { content: skillMd(name, "# Edited") },
        }),
        ["content"],
        "skill content",
      );
      expectLocked(
        await ctx.api("PUT", `/api/skills/${skillId}/files/guide.md`, {
          body: { content: "Edited\n" },
        }),
        ["files"],
        "skill file",
      );
      expectLocked(
        await ctx.api("PUT", `/api/skills/${skillId}`, { body: { ownerAgentId: workerId } }),
        ["ownerAgentId"],
        "skill owner (lock-only)",
      );
      expectLocked(await ctx.api("DELETE", `/api/skills/${skillId}`), [], "skill delete");

      // The same refusal over MCP, for a lead too.
      const refused = expectToolError(
        await callTool(leadConn, "update-schedule", { scheduleId, description: "Edited" }),
        "extension-asset-detach",
        "MCP update-schedule description",
      );
      expect(
        refused.data.reason === "managed_by_extension" &&
          refused.data.extensionName === name &&
          refused.data.detachTool === "extension-asset-detach",
        `MCP refusal data ${json(refused.data)}`,
      );
      expect(
        expectToolError(
          await callTool(leadConn, "skill-update", {
            skillId,
            content: skillMd(name, "# Edited"),
          }),
          "extension-asset-detach",
          "MCP skill-update content",
        ).data.reason === "managed_by_extension",
        "MCP skill-update refusal has no managed_by_extension reason",
      );
      const expectToolLocked = (data: Json, fields: string[], label: string) =>
        expect(
          data.reason === "managed_by_extension" &&
            data.detachTool === "extension-asset-detach" &&
            data.extensionId === extensionId &&
            data.extensionName === name &&
            json(data.fields) === json(fields),
          `${label}: refusal data ${json(data)}`,
        );
      expectToolLocked(
        expectToolError(
          await callTool(leadConn, "script-upsert", {
            name: `${name}-collect`,
            scope: "global",
            source: EDITED_SCRIPT,
            description: "Collect",
            intent: "Collect",
          }),
          "extension-asset-detach",
          "MCP script-upsert source",
        ).data,
        ["source"],
        "MCP script-upsert",
      );
      expectToolLocked(
        expectToolError(
          await callTool(leadConn, "script-delete", { name: `${name}-collect`, scope: "global" }),
          "extension-asset-detach",
          "MCP script-delete",
        ).data,
        [],
        "MCP script-delete",
      );
      expectToolLocked(
        expectToolError(
          await callTool(leadConn, "skill-delete", { skillId }),
          "extension-asset-detach",
          "MCP skill-delete",
        ).data,
        [],
        "MCP skill-delete",
      );
      expectStates(
        { schedule: "managed", script: "managed", skill: "managed", workflow: "managed" },
        "after the refused edits",
      );

      // ── Operator settings save, the full dashboard edit-dialog body included ──
      const schedule = await get(`/api/schedules/${scheduleId}`, "read before the dialog save");
      const dialog = await ctx.api("PUT", `/api/schedules/${scheduleId}`, {
        body: {
          name: schedule.name,
          targetType: "script",
          taskTemplate: "",
          workflowId: null,
          scriptName: schedule.scriptName,
          scriptArgs: schedule.scriptArgs,
          cronExpression: OPERATOR_CRON,
          intervalMs: null,
          description: schedule.description,
          taskType: schedule.taskType ?? "",
          tags: schedule.tags,
          priority: schedule.priority,
          targetAgentId: null,
          timezone: schedule.timezone,
          model: null,
          modelTier: null,
          params: schedule.params ?? {},
        },
      });
      expectStatus(dialog, [200], "dashboard dialog save of the cron");
      expect(
        asRecord(dialog.json).cronExpression === OPERATOR_CRON,
        `the dialog save did not change the cron: ${dialog.text.slice(0, 300)}`,
      );
      expectManagedBy(asRecord(dialog.json).managedBy, want, "schedule update response");
      const stored = ctx.db.get<{ taskTemplate: string | null; workflowId: string | null }>(
        sql`SELECT "taskTemplate", "workflowId" FROM scheduled_tasks WHERE id = ${scheduleId}`,
      );
      expect(
        stored?.taskTemplate === null && stored.workflowId === null,
        `the dialog save rewrote unchanged package fields: ${json(stored)}`,
      );
      expectToolOk(
        await callTool(leadConn, "update-schedule", { scheduleId, priority: 60 }),
        "MCP update-schedule priority",
      );
      const tagged = await ctx.api("PUT", `/api/schedules/${scheduleId}`, {
        body: { tags: ["e2e-mlk"] },
      });
      expectStatus(tagged, [200], "schedule tags (an operator setting)");
      expect(
        json(asRecord(tagged.json).tags) === json(["e2e-mlk"]),
        `the tags did not save: ${tagged.text.slice(0, 300)}`,
      );
      const cooled = await ctx.api("PUT", `/api/workflows/${workflowId}`, {
        body: { cooldown: { hours: 2 } },
      });
      expectStatus(cooled, [200], "workflow cooldown");
      expectManagedBy(asRecord(cooled.json).managedBy, want, "workflow update response");
      for (const isEnabled of [true, false]) {
        const toggled = await ctx.api("PUT", `/api/skills/${skillId}`, { body: { isEnabled } });
        expectStatus(toggled, [200], `skill isEnabled ${isEnabled}`);
        expectManagedBy(
          asRecord(asRecord(toggled.json).skill).managedBy,
          want,
          "skill update response",
        );
      }
      expectStatus(
        await ctx.api("PATCH", `/api/assets/script/${scriptId}/key`, {
          body: { key: `shared/${name}/` },
        }),
        [200],
        "script key",
      );
      expectStates(
        { schedule: "managed", script: "managed", skill: "managed", workflow: "managed" },
        "after the operator settings",
      );

      // ── Detach ──
      expectStatus(
        await ctx.api("POST", `/api/extensions/${extensionId}/enable`),
        [200],
        "enable the extension",
      );
      expect(
        (await get(`/api/schedules/${scheduleId}`, "read after enable")).enabled === true,
        "enable did not turn the managed schedule on",
      );
      const detachPath = `/api/assets/schedule/${scheduleId}/detach`;
      expectStatus(
        await ctx.api("POST", detachPath, { agentId: workerId }),
        [403],
        "a worker that did not install the extension detaches",
      );
      expectToolError(
        await callTool(workerConn, "extension-asset-detach", { kind: "schedule", id: scheduleId }),
        "Forbidden",
        "MCP worker detach",
      );
      expect(states().schedule === "managed", "a refused detach changed the state");
      const detached = expectToolOk(
        await callTool(leadConn, "extension-asset-detach", { kind: "schedule", id: scheduleId }),
        "MCP lead detach",
      );
      expect(
        detached.data.detached === true &&
          json(detached.data.managedBy) === json(managed("replaced")),
        `MCP detach result ${json(detached.data)}`,
      );
      const again = await ctx.api("POST", detachPath);
      expectStatus(again, [200], "detach again");
      expect(
        asRecord(again.json).detached === false && asRecord(again.json).name === `${name}-daily`,
        `a second detach changed something: ${again.text}`,
      );
      expectStatus(
        await ctx.api("POST", `/api/assets/schedule/${foreignId}/detach`),
        [404],
        "detach a schedule that no extension owns",
      );
      expectManagedBy(
        (await get(`/api/schedules/${scheduleId}`, "read the detached schedule")).managedBy,
        managed("replaced"),
        "detached schedule",
      );
      expectStates(
        { schedule: "replaced", script: "managed", skill: "managed", workflow: "managed" },
        "after the detach",
      );
      // The extension read lists its live assets with the same states (the dashboard's list).
      const listed = (
        (await get(`/api/extensions/${extensionId}`, "read the extension")).assets as Json[]
      ).map((asset) => `${asset.kind}:${asset.id}:${asset.state}`);
      expect(
        listed.includes(`schedule:${scheduleId}:replaced`) &&
          listed.includes(`workflow:${workflowId}:managed`) &&
          listed.includes(`script:${scriptId}:managed`) &&
          listed.includes(`skill:${skillId}:managed`) &&
          listed.length === 4,
        `the extension lists its assets as ${json(listed)}`,
      );
      // The extension wrote the schedule with no creator. The lead took it over, so it runs as
      // the lead from now on, never with the operator key.
      const creator = ctx.db.get<{ createdByAgentId: string | null }>(
        sql`SELECT "createdByAgentId" FROM scheduled_tasks WHERE id = ${scheduleId}`,
      );
      expect(
        creator?.createdByAgentId === leadId,
        `the detached schedule's creator is ${json(creator)}`,
      );
      const runs = ctx.db.query<{ agentId: string | null }>(
        sql`SELECT "agentId" FROM extension_runs WHERE "extensionId" = ${extensionId}
          AND event = 'asset.detach' AND subject = ${`schedule:${name}-daily`}`,
      );
      expect(
        runs.length === 1 && runs[0]?.agentId === leadId,
        `the detach run log is ${json(runs)}`,
      );
      const audited = await pollUntil(() => {
        const rows = ctx.db.query<{ principalId: string; decision: string }>(
          sql`SELECT "principalId", decision FROM permission_audit
            WHERE verb = 'extension.asset.detach' AND "resourceId" = ${extensionId}`,
        );
        return (
          rows.some((row) => row.principalId === leadId && row.decision === "allow") &&
          rows.some((row) => row.principalId === workerId && row.decision === "deny")
        );
      }, 10_000);
      expect(audited, "the detach decisions are not in the permission audit");

      // The detached schedule edits freely, and still names the extension it left.
      const mine = await ctx.api("PUT", `/api/schedules/${scheduleId}`, {
        body: { description: "Mine", scriptArgs: { hours: 5 } },
      });
      expectStatus(mine, [200], "edit the detached schedule");
      expectManagedBy(
        asRecord(mine.json).managedBy,
        managed("replaced"),
        "detached schedule update response",
      );

      // ── Enable and disable leave the detached schedule alone ──
      expectStatus(
        await ctx.api("POST", `/api/extensions/${extensionId}/disable`),
        [200],
        "disable the extension",
      );
      expect(
        (await get(`/api/schedules/${scheduleId}`, "read after disable")).enabled === true &&
          (await get(`/api/workflows/${workflowId}`, "read after disable")).enabled === false,
        "disable paused the detached schedule, or did not pause the managed workflow",
      );
      expectStatus(
        await ctx.api("PUT", `/api/schedules/${scheduleId}`, { body: { enabled: false } }),
        [200],
        "the user pauses the detached schedule",
      );
      expectStatus(
        await ctx.api("POST", `/api/extensions/${extensionId}/enable`),
        [200],
        "enable the extension again",
      );
      expect(
        (await get(`/api/schedules/${scheduleId}`, "read after enable")).enabled === false &&
          (await get(`/api/workflows/${workflowId}`, "read after enable")).enabled === true,
        "enable resumed the detached schedule, or did not resume the managed workflow",
      );

      // ── Version 2 skips the detached schedule and updates the managed workflow ──
      await install(ctx, bundle(name, "2.0.0", 48, "Collect v2"), "install version 2");
      await activate(2);
      const kept = await get(`/api/schedules/${scheduleId}`, "read after version 2");
      expect(
        json(kept.scriptArgs) === json({ hours: 5 }) && kept.description === "Mine",
        `version 2 overwrote the detached schedule: ${json(kept)}`,
      );
      const upgraded = await get(`/api/workflows/${workflowId}`, "read the workflow after v2");
      const nodes = asRecord(upgraded.definition).nodes as Json[];
      expect(
        nodes[0]?.label === "Collect v2" && json(upgraded.cooldown) === json({ hours: 2 }),
        `version 2 did not update the managed workflow: ${json(upgraded)}`,
      );
      expectStates(
        { schedule: "replaced", script: "managed", skill: "managed", workflow: "managed" },
        "after version 2",
      );
      expect(
        ctx.db.query(sql`SELECT id FROM scheduled_tasks WHERE name = ${`${name}-daily`}`).length ===
          1,
        "version 2 recreated the detached schedule",
      );

      // ── A schedule that no extension owns edits and deletes as before ──
      expectStatus(
        await ctx.api("PUT", `/api/schedules/${foreignId}`, { body: { description: "Free" } }),
        [200],
        "edit the foreign schedule",
      );
      expectStatus(
        await ctx.api("DELETE", `/api/schedules/${foreignId}`),
        [200],
        "delete the foreign schedule",
      );

      // ── A file import skips the managed workflow ──
      importDir = await mkdtemp(join(tmpdir(), "e2e-mlk-import-"));
      const importedName = `e2e-mlk-import-${ctx.nonce}`;
      const agentTask = (flowName: string) =>
        `name: ${flowName}\ndefinition:\n  nodes:\n    - id: review\n      type: agent-task\n      config:\n        template: imported\n`;
      await Bun.write(
        join(importDir, "swarm-import.yaml"),
        "workflows:\n  - id: report\n    file: workflows/report.yaml\n  - id: other\n    file: workflows/other.yaml\n",
      );
      await Bun.write(join(importDir, "workflows/report.yaml"), agentTask(`${name}-report`));
      await Bun.write(join(importDir, "workflows/other.yaml"), agentTask(importedName));
      const sourceId = `e2e-mlk-${ctx.nonce}`.toLowerCase();
      const sources = await ctx.api("PUT", "/api/config", {
        body: {
          scope: "global",
          scopeId: null,
          key: "SWARM_IMPORT_SOURCES",
          value: json([{ id: sourceId, type: "dir", path: importDir, onConflict: "overwrite" }]),
          isSecret: false,
        },
      });
      expectStatus(sources, [200], "set SWARM_IMPORT_SOURCES");
      configIds.push(asString(asRecord(sources.json).id, "import config id"));
      await leadConn.close();
      await workerConn.close();
      leadConn = undefined;
      workerConn = undefined;
      await ctx.restartSut();

      importedFlow = idOf("workflows", importedName);
      const afterImport = await get(`/api/workflows/${workflowId}`, "read after the import");
      expect(
        (asRecord(afterImport.definition).nodes as Json[])[0]?.label === "Collect v2",
        `the import overwrote the managed workflow: ${json(afterImport.definition)}`,
      );
      expect(states().workflow === "managed", "the import changed the workflow state");
      const log = await ctx.sutLog();
      expect(
        log.includes(
          `[import:${sourceId}] conflict workflow report: extension "${name}" manages the workflow "${name}-report", so the import skips it.`,
        ),
        "the import logged no diagnostic for the managed workflow",
      );

      // ── An agent that uninstalls takes over each workflow the uninstall keeps ──
      // The extension wrote the workflow with no creator. A changed setting keeps it at the
      // uninstall, and the lead uninstalls, so it runs as the lead, never with the operator key.
      expectStatus(
        await ctx.api("PUT", `/api/workflows/${workflowId}`, { body: { cooldown: { hours: 3 } } }),
        [200],
        "change a workflow setting before the uninstall",
      );
      expectStatus(
        await ctx.api("POST", `/api/extensions/${extensionId}/disable`),
        [200],
        "disable before the uninstall",
      );
      expectStatus(
        await ctx.api("DELETE", `/api/extensions/${extensionId}`, { agentId: leadId }),
        [200],
        "the lead uninstalls",
      );
      extensionId = undefined;
      const keptFlow = ctx.db.get<{ createdByAgentId: string | null }>(
        sql`SELECT "createdByAgentId" FROM workflows WHERE id = ${workflowId}`,
      );
      expect(
        keptFlow?.createdByAgentId === leadId,
        `the kept workflow's creator is ${json(keptFlow)}`,
      );
    });
  },
};
