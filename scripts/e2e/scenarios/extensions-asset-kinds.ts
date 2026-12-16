import { sql } from "../db";
import { asRecord, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { createUser, grantFixtureAdmin } from "./core-helpers";

export async function allowInlineBundles(ctx: ScenarioContext): Promise<string> {
  const flag = await ctx.api("PUT", "/api/config", {
    body: {
      scope: "global",
      key: "EXTENSION_ALLOW_INLINE_INSTALL",
      value: "true",
      isSecret: false,
    },
  });
  expectStatus(flag, [200, 201], "allow inline fixture");
  expect(
    await pollUntil(
      async () => {
        const response = await ctx.api("POST", "/api/extensions/install", {
          body: { manifest: {}, files: {} },
        });
        return response.status === 400 && !response.text.includes("inline_install_disabled");
      },
      15_000,
      250,
    ),
    "inline setting did not reload",
  );
  return asString(asRecord(flag.json).id, "flag id");
}

export function installedAssetId(
  ctx: ScenarioContext,
  extensionId: string,
  kind: string,
  name?: string,
): string {
  const rows = ctx.db.query<{ assetId: string; name: string }>(
    sql`SELECT "assetId", name FROM extension_assets WHERE "extensionId" = ${extensionId} AND kind = ${kind}`,
  );
  const row = name ? rows.find((item) => item.name === name) : rows[0];
  expect(row, `missing ${kind} asset`);
  return row.assetId;
}

export async function installInlineBundle(
  ctx: ScenarioContext,
  manifest: unknown,
  files: Record<string, string>,
) {
  const response = await ctx.api("POST", "/api/extensions/install", { body: { manifest, files } });
  expectStatus(response, [200], "install inline package");
  return asRecord(asRecord(response.json).extension);
}

export const extensionsAssetKinds: Scenario = {
  name: "extensions-asset-kinds",
  order: 174.1,
  async run(ctx) {
    const name = `asset-kinds-${ctx.nonce}`;
    const flag = await allowInlineBundles(ctx);
    let extensionId: string | undefined;
    let localScheduleId: string | undefined;
    const workerIds: string[] = [];
    const tasks: string[] = [];
    const modelProfile = `${name}-model`;
    const manifest = {
      name,
      description: "Synthetic target package",
      version: "1.0.0",
      runtime: "api",
      assets: {
        scripts: [{ name: `${name}-run`, file: "run.ts", description: "Return synthetic data" }],
        workflows: [{ file: "flow.json" }, { file: "gated.json" }],
        schedules: [
          {
            name: `${name}-script`,
            script: `${name}-run`,
            args: { value: 7 },
            intervalMs: 86_400_000,
          },
          { name: `${name}-workflow`, workflow: `${name}-flow`, intervalMs: 86_400_000 },
          {
            name: `${name}-task`,
            task: "task.md",
            taskType: "report",
            tags: ["fixture"],
            modelTier: "smol",
            placeholders: ["REPORT_NAME"],
            intervalMs: 86_400_000,
          },
          { name: `${name}-blocked`, task: "task.md", requires: ["gsc"], intervalMs: 86_400_000 },
        ],
      },
    };
    const files = {
      "run.ts": "export default async function run(args: unknown) { return args; }",
      "task.md": "Write {{REPORT_NAME}} from the package.",
      "flow.json": JSON.stringify({
        name: `${name}-flow`,
        definition: {
          nodes: [
            {
              id: "run",
              type: "swarm-script",
              config: { scriptName: `${name}-run`, scope: "global" },
            },
          ],
        },
      }),
      "gated.json": JSON.stringify({
        name: `${name}-gated`,
        requires: ["github"],
        placeholders: ["REPO_URL"],
        definition: {
          nodes: [
            {
              id: "run",
              type: "swarm-script",
              config: { scriptName: `${name}-run`, scope: "global" },
            },
          ],
        },
      }),
    };
    try {
      const invalid: Array<{ schedules: Array<Record<string, unknown>> }> = [
        { schedules: [{ ...manifest.assets.schedules[0], task: "task.md" }] },
        { schedules: [{ ...manifest.assets.schedules[0], modelTier: "smart" }] },
        { schedules: [{ ...manifest.assets.schedules[1], args: {} }] },
        { schedules: [{ ...manifest.assets.schedules[1], taskType: "stray" }] },
        { schedules: [{ ...manifest.assets.schedules[0], tags: ["stray"] }] },
        { schedules: [{ ...manifest.assets.schedules[2], task: "missing.md" }] },
        { schedules: [{ ...manifest.assets.schedules[1], workflow: `${name}-missing` }] },
        { schedules: [{ ...manifest.assets.schedules[0], cronExpression: "0 1 * * *" }] },
      ];
      for (const assets of invalid) {
        if (assets.schedules[0]!.name !== `${name}-task`)
          assets.schedules.push(manifest.assets.schedules[2]!);
        const response = await ctx.api("POST", "/api/extensions/install", {
          body: { manifest: { ...manifest, assets: { ...manifest.assets, ...assets } }, files },
        });
        expectStatus(response, [400], "reject invalid schedule without writes");
        expect(
          !ctx.db.get(sql`SELECT id FROM extensions WHERE name = ${name}`),
          "failed install left a parent",
        );
        expect(
          !ctx.db.get(sql`SELECT id FROM scripts WHERE name = ${`${name}-run`}`),
          "failed install left a script",
        );
      }
      // These executors belong to embedded templates. An ordinary install must
      // refuse a valid definition before it creates any workflow or parent.
      for (const node of [
        { type: "notify", config: { channel: "swarm", template: "Fixture" } },
        { type: "script", config: { runtime: "bash", script: "true" } },
        { type: "raw-llm", config: { prompt: "Fixture" } },
      ]) {
        const definition = { nodes: [{ id: "fixture", ...node }] };
        const response = await ctx.api("POST", "/api/extensions/install", {
          body: {
            manifest,
            files: { ...files, "flow.json": JSON.stringify({ name: `${name}-flow`, definition }) },
          },
        });
        expectStatus(response, [400], `reject embedded executor ${node.type} in an inline bundle`);
        expect(
          String(asRecord(response.json).diagnostics).includes(
            `unsupported extension workflow type "${node.type}"`,
          ),
          `expected executor policy refusal for ${node.type}`,
        );
        expect(
          !ctx.db.get(sql`SELECT id FROM extensions WHERE name = ${name}`),
          "refused executor left an installation",
        );
      }
      extensionId = asString((await installInlineBundle(ctx, manifest, files)).id, "extension id");
      const id = extensionId;
      const workflowId = installedAssetId(ctx, id, "workflow", `${name}-flow`);
      const taskScheduleId = installedAssetId(ctx, id, "schedule", `${name}-task`);
      const workflowScheduleId = installedAssetId(ctx, id, "schedule", `${name}-workflow`);
      for (const [suffix, target] of [
        ["script", "script"],
        ["workflow", "workflow"],
        ["task", "agent-task"],
      ]) {
        const response = await ctx.api(
          "GET",
          `/api/schedules/${installedAssetId(ctx, id, "schedule", `${name}-${suffix}`)}`,
        );
        expectStatus(response, [200], "read schedule target");
        const schedule = asRecord(response.json);
        expect(schedule.targetType === target, "wrong stored target type");
        if (suffix === "workflow")
          expect(schedule.workflowId === workflowId, "workflow target did not resolve");
        if (suffix === "task") {
          expect(
            schedule.taskTemplate === files["task.md"] &&
              schedule.taskType === "report" &&
              schedule.modelTier === "smol",
            "task prompt, type or initial model tier changed",
          );
          expect(
            JSON.stringify(schedule.tags) === '["fixture"]' &&
              JSON.stringify(schedule.requiredParams) === '["REPORT_NAME"]',
            "task tags or requirements changed",
          );
        }
      }
      const blockedId = installedAssetId(ctx, id, "schedule", `${name}-blocked`);
      const blockedSchedule = asRecord((await ctx.api("GET", `/api/schedules/${blockedId}`)).json);
      expect(
        JSON.stringify(blockedSchedule.requires) === '["gsc"]',
        "schedule integration requirement changed",
      );
      const gatedId = installedAssetId(ctx, id, "workflow", `${name}-gated`);
      const gated = asRecord((await ctx.api("GET", `/api/workflows/${gatedId}`)).json);
      expect(
        JSON.stringify(gated.requires) === '["github"]' &&
          JSON.stringify(gated.requiredParams) === '["REPO_URL"]',
        "workflow setup requirements changed",
      );
      expectStatus(await ctx.api("POST", `/api/extensions/${id}/enable`), [200], "enable package");
      expectStatus(
        await ctx.api("POST", `/api/schedules/${taskScheduleId}/run`),
        [400],
        "missing parameter keeps the schedule disabled",
      );
      expect(
        !ctx.db.get(sql`SELECT id FROM agent_tasks WHERE "scheduleId" = ${taskScheduleId}`),
        "missing setup created a task",
      );
      expectStatus(
        await ctx.api("POST", `/api/workflows/${gatedId}/trigger`, { body: {} }),
        [400],
        "missing requirements keep the workflow disabled",
      );
      expect(
        !ctx.db.get(
          sql`SELECT id FROM script_runs WHERE "workflowRunId" IN (SELECT id FROM workflow_runs WHERE "workflowId" = ${gatedId})`,
        ),
        "missing integration ran workflow script",
      );
      for (const harness of ["codex", "claude"]) {
        const response = await ctx.api("POST", "/api/agents", {
          body: {
            name: `${name}-${harness}`,
            role: "worker",
            status: "online",
            harness_provider: harness,
          },
        });
        expectStatus(response, [201], "create model validation worker");
        workerIds.push(asString(asRecord(response.json).id, "worker id"));
      }
      expectStatus(
        await ctx.api("POST", "/api/model-profiles", {
          body: {
            name: modelProfile,
            harness: "codex",
            model: "e2e-custom-codex-model",
            allowCustomModel: true,
          },
        }),
        [201],
        "create local model profile",
      );
      expectStatus(
        await ctx.api("PATCH", `/api/schedules/${taskScheduleId}`, {
          body: {
            params: { REPORT_NAME: "Phase Two" },
            targetAgentId: workerIds[0],
            profile: modelProfile,
            enabled: true,
          },
        }),
        [200],
        "configure task locally",
      );
      expectStatus(
        await ctx.api("PATCH", `/api/schedules/${taskScheduleId}`, {
          body: { targetAgentId: workerIds[1] },
        }),
        [400],
        "worker reassignment validates model profile",
      );
      // An unrelated workflow cannot capture a managed agent-task through the legacy binding path.
      const unrelated = await ctx.api("POST", "/api/workflows", {
        body: {
          name: `${name}-unrelated`,
          definition: {
            nodes: [
              {
                id: "run",
                type: "swarm-script",
                config: { scriptName: `${name}-run`, scope: "global" },
              },
            ],
          },
          triggers: [{ type: "schedule", scheduleId: taskScheduleId }],
        },
      });
      expectStatus(unrelated, [201], "add unrelated legacy trigger");
      const unrelatedId = asString(asRecord(unrelated.json).id, "unrelated workflow id");
      try {
        const initiatingUser = await createUser(ctx, `${name}-initiator`);
        await grantFixtureAdmin(ctx, initiatingUser);
        const minted = await ctx.api("POST", `/api/users/${initiatingUser}/mcp-tokens`, {
          body: {},
        });
        expectStatus(minted, [200], "create initiating user token");
        const userToken = asString(asRecord(minted.json).plaintext, "initiating user token");
        const run = await ctx.api("POST", `/api/schedules/${taskScheduleId}/run`, {
          apiKey: userToken,
        });
        expectStatus(run, [200], "run configured task");
        const task = asRecord(asRecord(run.json).task);
        tasks.push(asString(task.id, "task id"));
        expect(
          String(task.task).includes("Write Phase Two from the package."),
          "placeholder did not render",
        );
        expect(
          task.agentId === workerIds[0] &&
            task.profile === modelProfile &&
            task.taskType === "report",
          "operator model or worker selection was lost",
        );
        expect(task.requestedByUserId === initiatingUser, "manual task lost the initiating user");
        const origin = ctx.db.get<{ extensionId: string; version: number }>(
          sql`SELECT "extensionId", version FROM extension_origins WHERE kind = 'task' AND "entityId" = ${task.id}`,
        );
        expect(
          origin?.extensionId === id && origin.version === 1,
          "task origin does not match the active installation and version",
        );
        expect(
          !ctx.db.get(sql`SELECT id FROM workflow_runs WHERE "workflowId" = ${unrelatedId}`),
          "legacy trigger captured a managed task",
        );
      } finally {
        await ctx.api("DELETE", `/api/workflows/${unrelatedId}`);
      }
      for (const path of [`/api/schedules/${blockedId}`, `/api/workflows/${gatedId}`]) {
        const enable = await ctx.api("PUT", path, { body: { enabled: true } });
        expectStatus(enable, [400], "missing integration prevents enablement");
        expect(
          String(asRecord(enable.json).error).includes("needs_setup:"),
          "missing integration must report setup failure",
        );
        expect(
          asRecord((await ctx.api("GET", path)).json).enabled === false,
          "the failed enablement changed the stored flag",
        );
      }
      const blocked = await ctx.api("POST", `/api/schedules/${blockedId}/run`);
      expectStatus(blocked, [400], "a disabled schedule cannot dispatch");
      expect(
        !ctx.db.get(sql`SELECT id FROM agent_tasks WHERE "scheduleId" = ${blockedId}`),
        "missing integration created a task",
      );
      expectStatus(
        await ctx.api("PATCH", `/api/schedules/${taskScheduleId}`, {
          body: { enabled: false },
        }),
        [200],
        "pause the configured task",
      );
      expectStatus(
        await ctx.api("POST", `/api/extensions/${id}/disable`),
        [200],
        "disable package",
      );
      expectStatus(await ctx.api("POST", `/api/extensions/${id}/enable`), [200], "resume package");
      expect(
        asRecord((await ctx.api("GET", `/api/schedules/${taskScheduleId}`)).json).enabled === false,
        "package restart overrode an operator pause after setup",
      );
      expectStatus(
        await ctx.api("PATCH", `/api/schedules/${taskScheduleId}`, { body: { enabled: true } }),
        [200],
        "resume task",
      );
      const firstHash = ctx.db.get<{ seededHash: string }>(
        sql`SELECT "seededHash" FROM extension_assets WHERE "assetId" = ${workflowScheduleId}`,
      )?.seededHash;
      const updated = { ...manifest, version: "1.0.1" };
      await installInlineBundle(ctx, updated, {
        ...files,
        "task.md": "Updated {{REPORT_NAME}} from the package.",
      });
      const retained = asRecord((await ctx.api("GET", `/api/schedules/${taskScheduleId}`)).json);
      expect(
        retained.taskTemplate === "Updated {{REPORT_NAME}} from the package." &&
          retained.profile === modelProfile &&
          retained.targetAgentId === workerIds[0] &&
          asRecord(retained.params).REPORT_NAME === "Phase Two",
        "update lost operator configuration",
      );
      expect(
        installedAssetId(ctx, id, "workflow", `${name}-flow`) === workflowId,
        "upgrade changed workflow id",
      );
      expect(
        ctx.db.get<{ seededHash: string }>(
          sql`SELECT "seededHash" FROM extension_assets WHERE "assetId" = ${workflowScheduleId}`,
        )?.seededHash === firstHash,
        "workflow ID destabilized schedule hash",
      );
      const changed = {
        ...updated,
        version: "1.0.2",
        assets: {
          ...manifest.assets,
          schedules: [
            manifest.assets.schedules[0],
            { name: `${name}-workflow`, task: "task.md", intervalMs: 86_400_000 },
            manifest.assets.schedules[2],
          ],
        },
      };
      await installInlineBundle(ctx, changed, files);
      const changedSchedule = asRecord(
        (await ctx.api("GET", `/api/schedules/${workflowScheduleId}`)).json,
      );
      expect(
        changedSchedule.targetType === "agent-task" &&
          changedSchedule.workflowId === undefined &&
          changedSchedule.scriptName === undefined &&
          changedSchedule.taskTemplate === files["task.md"],
        "target change left stale fields",
      );
      await installInlineBundle(ctx, changed, files);
      expect(
        installedAssetId(ctx, id, "schedule", `${name}-workflow`) === workflowScheduleId,
        "repeat activation changed schedule id",
      );
      expectStatus(
        await ctx.api(
          "POST",
          `/api/schedules/${installedAssetId(ctx, id, "schedule", `${name}-script`)}/run`,
        ),
        [200],
        "script target still runs",
      );
      // Exercise workflow dispatch before removal of the dependency chain.
      await installInlineBundle(ctx, { ...manifest, version: "1.0.3" }, files);
      expectStatus(
        await ctx.api("POST", `/api/schedules/${workflowScheduleId}/run`),
        [200],
        "workflow target runs under its package",
      );
      const local = await ctx.api("POST", "/api/schedules", {
        body: {
          name: `local-${name}`,
          targetType: "workflow",
          workflowId,
          intervalMs: 86400000,
          enabled: true,
        },
      });
      expectStatus(local, [201], "create a local schedule using the managed workflow");
      localScheduleId = asString(asRecord(local.json).id, "local schedule id");
      const hookName = `${name}-hold`;
      const releaseText = `release ${ctx.nonce}`;
      const hookSource = `import type { SwarmExtension } from "swarm-extension";
let resume: (() => void) | undefined;
const extension: SwarmExtension = (api) => {
  api.on("pre.task.create", async (event, ctx) => {
    if (event.description === ${JSON.stringify(releaseText)}) { resume?.(); return; }
    if (event.options.scheduleId === ${JSON.stringify(taskScheduleId)}) {
      await ctx.state.incr("waiting");
      await new Promise<void>((resolve) => { resume = resolve; });
    }
  });
};
export default extension;`;
      const hookId = asString(
        (
          await installInlineBundle(
            ctx,
            {
              name: hookName,
              description: "Hold schedule preparation",
              version: "1.0.0",
              runtime: "api",
              assets: { hooks: "hooks.ts" },
            },
            { "hooks.ts": hookSource },
          )
        ).id,
        "holding hook id",
      );
      try {
        expectStatus(
          await ctx.api("POST", `/api/extensions/${hookId}/enable`),
          [200],
          "enable preparation barrier",
        );
        for (const [index, mutation] of ["params", "upgrade", "uninstall"].entries()) {
          if (mutation === "upgrade") {
            expectStatus(
              await ctx.api("PATCH", `/api/schedules/${taskScheduleId}`, {
                body: { params: { REPORT_NAME: "Phase Two" } },
              }),
              [200],
              "restore required parameter",
            );
          }
          const count = ctx.db.get<{ n: number }>(
            sql`SELECT count(*) AS n FROM agent_tasks WHERE "scheduleId" = ${taskScheduleId}`,
          )?.n;
          const pending = ctx.api("POST", `/api/schedules/${taskScheduleId}/run`);
          expect(
            await pollUntil(
              async () =>
                Number(
                  ctx.db.get<{ value: string }>(
                    sql`SELECT value FROM kv_entries WHERE namespace = ${`extension:${hookId}`} AND key = ${`ext:${hookName}:waiting`}`,
                  )?.value,
                ) ===
                index + 1,
              5_000,
              25,
            ),
            "schedule did not enter the preparation barrier",
          );
          try {
            if (mutation === "params")
              expectStatus(
                await ctx.api("PATCH", `/api/schedules/${taskScheduleId}`, {
                  body: { params: {} },
                }),
                [200],
                "clear parameter during preparation",
              );
            else if (mutation === "upgrade")
              await installInlineBundle(
                ctx,
                { ...manifest, version: "1.0.4" },
                { ...files, "task.md": "Next revision {{REPORT_NAME}}." },
              );
            else {
              expectStatus(
                await ctx.api("POST", `/api/extensions/${id}/disable`),
                [200],
                "disable during preparation",
              );
              expectStatus(
                await ctx.api("DELETE", `/api/extensions/${id}`),
                [200],
                "uninstall during preparation",
              );
              extensionId = undefined;
            }
          } finally {
            const release = await ctx.api("POST", "/api/tasks", {
              body: { task: releaseText, agentId: workerIds[0], routingReason: "human_pinned" },
            });
            expectStatus(release, [201], "release preparation barrier");
            tasks.push(asString(asRecord(release.json).id, "release task id"));
          }
          expectStatus(await pending, [500], "stale prepared task must fail");
          expect(
            ctx.db.get<{ n: number }>(
              sql`SELECT count(*) AS n FROM agent_tasks WHERE "scheduleId" = ${taskScheduleId}`,
            )?.n === count,
            "stale preparation inserted a task",
          );
        }
      } finally {
        await ctx.api("POST", `/api/extensions/${hookId}/disable`);
        await ctx.api("DELETE", `/api/extensions/${hookId}`);
      }
      expect(
        !ctx.db.get(sql`SELECT id FROM scheduled_tasks WHERE id = ${workflowScheduleId}`) &&
          !ctx.db.get(sql`SELECT id FROM workflows WHERE id = ${workflowId}`),
        "uninstall left managed dependencies",
      );
      const dependent = asRecord((await ctx.api("GET", `/api/schedules/${localScheduleId}`)).json);
      expect(
        dependent.enabled === false &&
          !dependent.nextRunAt &&
          dependent.workflowId === workflowId &&
          String(dependent.lastErrorMessage).includes(`${name}-flow`),
        "uninstall must pause the local schedule and identify its missing workflow",
      );
    } finally {
      if (localScheduleId) await ctx.api("DELETE", `/api/schedules/${localScheduleId}`);
      if (extensionId) {
        await ctx.api("POST", `/api/extensions/${extensionId}/disable`);
        await ctx.api("DELETE", `/api/extensions/${extensionId}`);
      }
      for (const task of tasks) await ctx.api("POST", `/api/tasks/${task}/cancel`, { body: {} });
      await ctx.api("DELETE", `/api/model-profiles/${modelProfile}`);
      for (const worker of workerIds)
        await ctx.api("POST", "/close", { agentId: worker, body: {} });
      await ctx.api("DELETE", `/api/config/${flag}`);
    }
  },
};
