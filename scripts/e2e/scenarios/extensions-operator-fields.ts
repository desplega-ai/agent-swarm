import { sql } from "../db";
import { type ApiResponse, asRecord, asRecords, asString, expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { registerLead, retireAgent } from "./core-helpers";
import {
  allowInlineBundles,
  installedAssetId,
  installInlineBundle,
} from "./extensions-asset-kinds";

const collections = {
  script: "scripts",
  schedule: "schedules",
  workflow: "workflows",
  skill: "skills",
};

async function checkReplacement(
  ctx: ScenarioContext,
  kind: keyof typeof collections,
  id: string,
  owner: { extensionId: string; extensionName: string } | null,
) {
  const check = (row: Record<string, unknown>) => {
    expect(row.id === id, `${kind} read resolved a different ID`);
    if (owner) {
      const replaces = asRecord(row.replaces);
      expect(
        row.managedBy === null &&
          replaces.extensionId === owner.extensionId &&
          replaces.extensionName === owner.extensionName &&
          Object.keys(replaces).length === 2,
        `${kind} replacement does not identify its original installation`,
      );
    } else expect(row.replaces === null, `${kind} inherited another ID's replacement`);
  };
  const collection = collections[kind];
  for (const fields of ["slim", "full"]) {
    for (const path of [collection, ...(kind === "schedule" ? ["scheduled-tasks"] : [])]) {
      const response = await ctx.api("GET", `/api/${path}?fields=${fields}`);
      expectStatus(response, [200], `list ${kind} replacements ${fields}`);
      const rows =
        kind === "workflow"
          ? (response.json as unknown[]).map(asRecord)
          : asRecords(response.json, path === "scheduled-tasks" ? "scheduledTasks" : collection);
      const row = rows.find((row) => row.id === id);
      expect(row, `${kind} replacement is absent from the ${fields} list`);
      check(row);
    }
  }
  const response = await ctx.api("GET", `/api/${collection}/${id}`);
  expectStatus(response, [200], `read ${kind} replacement detail`);
  check(kind === "script" ? asRecord(asRecord(response.json).script) : asRecord(response.json));
}

export const extensionsOperatorFields: Scenario = {
  name: "extensions-operator-fields",
  order: 174.3,
  async run(ctx) {
    const fixture = await ctx.startFixtureSut("base-db", ctx.llm.env);
    ctx = { ...ctx, api: fixture.api, db: fixture.db, connectMcp: fixture.connectMcp };
    const name = `operator-fields-${ctx.nonce}`;
    const flag = await allowInlineBundles(ctx);
    const lead = await registerLead(ctx, "operator-fields");
    let extensionId: string | undefined;
    let replacementWorkflowId: string | undefined;
    let keptScriptId: string | undefined;
    let keptScriptName = `${name}-kept`;
    let detachedScheduleId: string | undefined;
    let replacedSkillId: string | undefined;
    const unrelated: Array<{ kind: keyof typeof collections; id: string; deletePath: string }> = [];
    const script = (revision: number) =>
      `export default async function run() { return { revision: ${revision} }; }\n`;
    const manifest = {
      name,
      description: "Operator settings fixture",
      version: "1.0.0",
      runtime: "api",
      assets: {
        scripts: [
          { name: `${name}-run`, file: "run.ts", description: "Package script" },
          { name: `${name}-kept`, file: "kept.ts", description: "Preserved script" },
        ],
        schedules: [
          {
            name: `${name}-script`,
            script: `${name}-run`,
            // These distinct JSON keys compare equal under locale collation.
            args: { hours: 1, a: { zz: 1, b: 2, "e\u0301": 3, "\u00e9": 4 }, z: 3 },
            cronExpression: "0 9 * * *",
          },
          {
            name: `${name}-daily`,
            task: "task.md",
            cronExpression: "0 9 * * *",
            timezone: "UTC",
            placeholders: ["REPORT"],
          },
        ],
        workflows: [{ file: "flow.json" }, { file: "copy.json" }],
        skills: [{ dir: "guide" }],
      },
    };
    const workflow = (revision: number, extra: Record<string, string> = {}) => ({
      name: `${name}-flow`,
      description: "Package description",
      input: { report: "package", ...extra },
      cooldown: { seconds: revision },
      definition: {
        nodes: [
          {
            id: "run",
            type: "swarm-script",
            config: { scriptName: `${name}-run`, scope: "global", args: { revision } },
          },
        ],
      },
    });
    const files = (revision: number, extra: Record<string, string> = {}) => ({
      "run.ts": script(revision),
      "kept.ts": script(revision),
      "task.md": `Package revision ${revision}: {{REPORT}}`,
      "flow.json": JSON.stringify(workflow(revision, extra)),
      "copy.json": JSON.stringify({ ...workflow(revision), name: `${name}-copy` }),
      "guide/SKILL.md": `---\nname: ${name}-guide\ndescription: Package guide\n---\nGuide revision ${revision}\n`,
    });
    const expectManagedRefusal = (response: ApiResponse, label: string) => {
      expectStatus(response, [403], label);
      const error = asRecord(response.json);
      expect(
        error.code === "managed_by_extension" &&
          error.extensionId === extensionId &&
          error.extensionName === name,
        `${label} must identify the managed package`,
      );
    };
    const expectCallerReview = async (scheduleId: string, stage: string) => {
      const before = asRecord((await ctx.api("GET", `/api/schedules/${scheduleId}`)).json);
      for (let attempt = 0; attempt < 2; attempt++) {
        const paused = await ctx.api("POST", `/api/schedules/${scheduleId}/run`);
        // An intended refusal is never an internal error, and it tells the caller what to do.
        expectStatus(paused, [403], `refuse a schedule without a verified caller ${stage}`);
        const error = String(asRecord(paused.json).error);
        expect(
          error.includes("caller review") &&
            error.includes("No run started.") &&
            error.includes("fork the schedule with your own user token or as the Lead"),
          `schedule refusal does not identify caller review or the fork action: ${error}`,
        );
      }
      const after = asRecord((await ctx.api("GET", `/api/schedules/${scheduleId}`)).json);
      expect(
        String(after.lastErrorMessage).includes("caller review"),
        "schedule stores the caller review diagnostic",
      );
      expect(
        JSON.stringify({
          ...after,
          lastErrorAt: before.lastErrorAt,
          lastErrorMessage: before.lastErrorMessage,
          lastUpdatedAt: before.lastUpdatedAt,
        }) === JSON.stringify(before),
        "caller review preserves the occurrence, error count and operator settings",
      );
      if (before.lastErrorMessage === after.lastErrorMessage)
        expect(
          before.lastUpdatedAt === after.lastUpdatedAt && before.lastErrorAt === after.lastErrorAt,
          "repeated caller review does not write the schedule again",
        );
      expect(
        !!ctx.db.get(
          sql`SELECT "extensionId" FROM extension_origins WHERE kind = 'extension-caller-review:schedule' AND "entityId" = ${scheduleId}`,
        ),
        "schedule retains its durable caller review marker",
      );
      for (const table of [sql`script_runs`, sql`workflow_runs`, sql`agent_tasks`])
        expect(
          ctx.db.get<{ n: number }>(
            sql`SELECT COUNT(*) AS n FROM ${table} WHERE "scheduleId" = ${scheduleId}`,
          )?.n === 0,
          "caller review creates no execution records",
        );
    };
    try {
      const agentCount = ctx.db.get<{ n: number }>(sql`SELECT COUNT(*) AS n FROM agents`)!.n;
      extensionId = asString(
        (await installInlineBundle(ctx, manifest, files(1))).id,
        "extension id",
      );
      const id = extensionId;
      const owner = { extensionId: id, extensionName: name };
      const scheduleId = installedAssetId(ctx, id, "schedule", `${name}-daily`);
      const workflowId = installedAssetId(ctx, id, "workflow", `${name}-flow`);
      const copyId = installedAssetId(ctx, id, "workflow", `${name}-copy`);
      replacementWorkflowId = copyId;
      const skillId = installedAssetId(ctx, id, "skill");
      const runId = installedAssetId(ctx, id, "script", `${name}-run`);
      keptScriptId = installedAssetId(ctx, id, "script", `${name}-kept`);
      expectStatus(await ctx.api("POST", `/api/extensions/${id}/enable`), [200], "enable package");
      const nestedId = installedAssetId(ctx, id, "schedule", `${name}-script`);
      expectStatus(
        await ctx.api("POST", `/api/extensions/${id}/disable`),
        [200],
        "disable nested package",
      );
      expectStatus(
        await ctx.api("POST", `/api/extensions/${id}/enable`),
        [200],
        "reload nested package digest",
      );
      const nested = ctx.db.get<{ scriptArgs: string }>(
        sql`SELECT "scriptArgs" FROM scheduled_tasks WHERE id = ${nestedId}`,
      );
      const nestedArgs = JSON.parse(nested!.scriptArgs) as {
        hours: number;
        a: Record<string, number>;
        z: number;
      };
      expect(
        nestedArgs.hours === 1 &&
          nestedArgs.a.zz === 1 &&
          nestedArgs.a.b === 2 &&
          nestedArgs.a["e\u0301"] === 3 &&
          nestedArgs.a["\u00e9"] === 4 &&
          nestedArgs.z === 3,
        "nested argument values survive JSON storage and package reload",
      );
      expectStatus(
        await ctx.api("PATCH", `/api/schedules/${scheduleId}`, {
          body: {
            cronExpression: "0 6 * * *",
            timezone: "Europe/Madrid",
            params: { REPORT: "operator" },
            priority: 8,
          },
        }),
        [200],
        "configure schedule",
      );
      expectStatus(
        await ctx.api("PATCH", `/api/schedules/${scheduleId}`, { body: { enabled: true } }),
        [200],
        "enable configured schedule",
      );
      const timing = asRecord(
        (await ctx.api("GET", `/api/schedules/${scheduleId}`)).json,
      ).nextRunAt;
      expectStatus(
        await ctx.api("PUT", `/api/workflows/${workflowId}`, {
          body: {
            enabled: false,
            description: "Operator description",
            cooldown: { seconds: 123 },
            input: { report: "operator" },
            params: {},
            dir: "/tmp/operator-fields",
            vcsRepo: "example/operator",
          },
        }),
        [200],
        "configure workflow",
      );
      expectStatus(
        await ctx.api("PUT", `/api/skills/${skillId}`, { body: { isEnabled: false } }),
        [200],
        "pause skill",
      );
      for (const [kind, assetId] of [
        ["script", runId],
        ["schedule", scheduleId],
        ["workflow", workflowId],
      ]) {
        expectStatus(
          await ctx.api("PATCH", `/api/assets/${kind}/${assetId}/key`, {
            body: { key: `shared/${name}/${kind}/` },
          }),
          [200],
          "set operator namespace",
        );
      }
      const scriptSettings = () =>
        JSON.stringify(
          ctx.db.query(
            sql`SELECT id, source, executor FROM scripts WHERE id = ${runId} OR id = ${keptScriptId} ORDER BY id`,
          ),
        );
      const beforeScriptWrites = scriptSettings();
      expectManagedRefusal(
        await ctx.api("POST", "/api/scripts/upsert", {
          agentId: lead,
          body: {
            name: `${name}-run`,
            scope: "global",
            source: script(1),
            description: "Package script",
            intent: "Package script",
            executor: "quickjs",
          },
        }),
        "refuse a managed script executor change",
      );
      expectManagedRefusal(
        await ctx.api("POST", "/api/scripts/upsert", {
          agentId: lead,
          body: {
            name: `${name}-kept`,
            scope: "global",
            source: script(99),
            description: "Preserved script",
            intent: "Preserved script",
          },
        }),
        "refuse a managed script content change",
      );
      expect(
        scriptSettings() === beforeScriptWrites,
        "refused script writes changed managed content",
      );
      // Reproduce settings and content that predate the managed write lock.
      await fixture.restart({
        offline: [
          sql`UPDATE scripts SET executor = 'quickjs' WHERE id = ${runId}`,
          sql`UPDATE scripts SET source = ${script(99)} WHERE id = ${keptScriptId}`,
        ],
      });

      await installInlineBundle(
        ctx,
        { ...manifest, version: "2.0.0" },
        files(2, { added: "new-default" }),
      );
      const schedule = asRecord((await ctx.api("GET", `/api/schedules/${scheduleId}`)).json);
      expect(
        schedule.taskTemplate === "Package revision 2: {{REPORT}}",
        "schedule content did not update",
      );
      expect(
        schedule.cronExpression === "0 6 * * *" &&
          schedule.timezone === "Europe/Madrid" &&
          schedule.nextRunAt === timing,
        "schedule timing changed during package update",
      );
      expect(
        asRecord(schedule.params).REPORT === "operator" &&
          schedule.priority === 8 &&
          schedule.enabled === true,
        "schedule operator settings changed",
      );
      const flow = asRecord((await ctx.api("GET", `/api/workflows/${workflowId}`)).json);
      expect(
        asRecord(flow.input).report === "operator" && asRecord(flow.input).added === "new-default",
        "workflow defaults replaced operator input",
      );
      expect(
        asRecord(flow.cooldown).seconds === 123 &&
          flow.description === "Operator description" &&
          flow.enabled === false &&
          flow.dir === "/tmp/operator-fields" &&
          flow.vcsRepo === "example/operator",
        "workflow operator settings changed",
      );
      expect(
        JSON.stringify(flow.definition).includes('"revision":2'),
        "workflow definition did not update",
      );
      expect(
        ctx.db.get<{ isEnabled: number; content: string }>(
          sql`SELECT "isEnabled", content FROM skills WHERE id = ${skillId}`,
        )?.isEnabled === 0,
        "skill pause changed",
      );
      expect(
        ctx.db
          .get<{ content: string }>(sql`SELECT content FROM skills WHERE id = ${skillId}`)
          ?.content.includes("revision 2"),
        "skill content did not update",
      );
      const run = ctx.db.get<{ source: string; executor: string; key: string }>(
        sql`SELECT source, executor, key FROM scripts WHERE id = ${runId}`,
      )!;
      expect(
        run.source === script(2) &&
          run.executor === "quickjs" &&
          run.key === `shared/${name}/script/`,
        "script update reset executor or namespace",
      );
      expect(
        ctx.db.get<{ source: string }>(sql`SELECT source FROM scripts WHERE id = ${keptScriptId}`)
          ?.source === script(99),
        "script edit was overwritten",
      );
      expect(
        ctx.db.get<{ state: string }>(
          sql`SELECT state FROM extension_assets WHERE "assetId" = ${keptScriptId}`,
        )?.state === "replaced",
        "script edit has no replacement reservation",
      );
      await checkReplacement(ctx, "script", keptScriptId, owner);
      for (const [kind, assetId] of [
        ["schedule", scheduleId],
        ["workflow", workflowId],
      ]) {
        expect(
          ctx.db.get<{ state: string }>(
            sql`SELECT state FROM extension_assets WHERE "assetId" = ${assetId}`,
          )?.state === "managed",
          "operator edit detached ownership",
        );
        const table = kind === "schedule" ? sql`scheduled_tasks` : sql`workflows`;
        expect(
          ctx.db.get<{ key: string }>(sql`SELECT key FROM ${table} WHERE id = ${assetId}`)?.key ===
            `shared/${name}/${kind}/`,
          "operator namespace changed",
        );
      }

      // Only input defaults change. The definition and all operator keys stay intact.
      await installInlineBundle(
        ctx,
        { ...manifest, version: "3.0.0" },
        files(2, { added: "changed-default", later: "third-default" }),
      );
      const inputOnly = asRecord((await ctx.api("GET", `/api/workflows/${workflowId}`)).json);
      expect(
        asRecord(inputOnly.input).added === "new-default" &&
          asRecord(inputOnly.input).later === "third-default",
        "input-only update lost existing keys or omitted new keys",
      );
      await installInlineBundle(
        ctx,
        { ...manifest, version: "4.0.0" },
        files(2, { added: "changed-default", later: "third-default" }),
      );
      const repeated = asRecord((await ctx.api("GET", `/api/workflows/${workflowId}`)).json);
      expect(
        repeated.lastUpdatedAt === inputOnly.lastUpdatedAt,
        "identical effective content wrote the workflow again",
      );

      // A renamed or deleted replacement keeps its original ID and name reservation.
      expectManagedRefusal(
        await ctx.api("PUT", `/api/workflows/${copyId}`, { body: { name: `${name}-my-copy` } }),
        "refuse a managed workflow rename",
      );
      expect(
        asRecord((await ctx.api("GET", `/api/workflows/${copyId}`)).json).name === `${name}-copy`,
        "refused rename changed the managed workflow",
      );
      await fixture.restart({
        offline: [
          sql`UPDATE workflows SET name = ${`${name}-my-copy`} WHERE id = ${copyId}`,
          sql`UPDATE skills SET content = ${files(99)["guide/SKILL.md"]} WHERE id = ${skillId}`,
        ],
      });
      await installInlineBundle(ctx, { ...manifest, version: "5.0.0" }, files(3));
      replacedSkillId = skillId;
      await checkReplacement(ctx, "workflow", copyId, owner);
      await checkReplacement(ctx, "skill", skillId, owner);
      expect(
        !ctx.db.get(sql`SELECT id FROM workflows WHERE name = ${`${name}-copy`}`),
        "upgrade recreated a renamed copy",
      );
      expectStatus(
        await ctx.api("DELETE", `/api/workflows/${copyId}`),
        [204],
        "delete local workflow",
      );
      replacementWorkflowId = undefined;
      const recreated = await ctx.api("POST", "/api/workflows", {
        body: { ...workflow(77), name: `${name}-copy`, enabled: false },
      });
      expectStatus(recreated, [201], "create unrelated same-name workflow");
      const recreatedId = asString(asRecord(recreated.json).id, "unrelated workflow id");
      expect(recreatedId !== copyId, "same-name workflow reused the replacement ID");
      replacementWorkflowId = recreatedId;
      await checkReplacement(ctx, "workflow", recreatedId, null);
      await installInlineBundle(ctx, { ...manifest, version: "6.0.0" }, files(4));
      expect(
        ctx.db.get<{ assetId: string; state: string }>(
          sql`SELECT "assetId", state FROM extension_assets WHERE "extensionId" = ${id} AND name = ${`${name}-copy`}`,
        )?.assetId === copyId,
        "name reuse transferred a reservation",
      );
      expect(
        JSON.stringify(
          asRecord((await ctx.api("GET", `/api/workflows/${recreatedId}`)).json).definition,
        ).includes('"revision":77'),
        "upgrade overwrote a same-name user row",
      );
      expectManagedRefusal(
        await ctx.api("PATCH", `/api/schedules/${nestedId}`, {
          body: { description: "Local replacement" },
        }),
        "refuse a managed schedule content change",
      );
      const nestedBeforeDrift = asRecord((await ctx.api("GET", `/api/schedules/${nestedId}`)).json);
      expect(
        nestedBeforeDrift.description !== "Local replacement",
        "refused schedule write changed managed content",
      );
      await fixture.restart({
        offline: [
          sql`UPDATE scheduled_tasks SET description = 'Local replacement' WHERE id = ${nestedId}`,
        ],
      });
      detachedScheduleId = nestedId;
      await installInlineBundle(ctx, { ...manifest, version: "6.1.0" }, files(4));
      await checkReplacement(ctx, "schedule", nestedId, owner);
      await expectCallerReview(nestedId, "before dropping the package asset");
      // Reuse each remaining reserved name with a different live ID.
      expectStatus(
        await ctx.api("PATCH", `/api/schedules/${nestedId}`, {
          body: { name: `${name}-local-script` },
        }),
        [200],
        "rename the independent schedule replacement",
      );
      expectStatus(
        await ctx.api("PUT", `/api/skills/${skillId}`, {
          body: {
            content: files(99)["guide/SKILL.md"].replace(
              `name: ${name}-guide`,
              `name: ${name}-local-guide`,
            ),
          },
        }),
        [200],
        "rename the independent skill replacement",
      );
      // The script API selects by name and does not expose a rename operation.
      await fixture.restart({
        offline: [
          sql`UPDATE scripts SET name = ${`${name}-local-kept`} WHERE id = ${keptScriptId}`,
        ],
      });
      keptScriptName = `${name}-local-kept`;
      const newScript = await ctx.api("POST", "/api/scripts/upsert", {
        agentId: lead,
        body: { name: `${name}-kept`, scope: "global", source: script(77) },
      });
      expectStatus(newScript, [200], "reuse the script name with an independent ID");
      const scripts = await ctx.api("GET", "/api/scripts?scope=global");
      expectStatus(scripts, [200], "find the independent same-name script");
      unrelated.push({
        kind: "script",
        id: asString(
          asRecords(scripts.json, "scripts").find((row) => row.name === `${name}-kept`)?.id,
          "same-name script ID",
        ),
        deletePath: `/api/scripts/${name}-kept?scope=global`,
      });
      const newSchedule = await ctx.api("POST", "/api/schedules", {
        agentId: lead,
        body: {
          name: `${name}-script`,
          targetType: "script",
          scriptName: `${name}-run`,
          intervalMs: 86_400_000,
          enabled: false,
        },
      });
      expectStatus(newSchedule, [201], "reuse the schedule name with an independent ID");
      const newScheduleId = asString(asRecord(newSchedule.json).id, "same-name schedule ID");
      unrelated.push({
        kind: "schedule",
        id: newScheduleId,
        deletePath: `/api/schedules/${newScheduleId}`,
      });
      const newSkill = await ctx.api("POST", "/api/skills", {
        body: { content: files(77)["guide/SKILL.md"], scope: "global" },
      });
      expectStatus(newSkill, [201], "reuse the skill name with an independent ID");
      const newSkillId = asString(asRecord(asRecord(newSkill.json).skill).id, "same-name skill ID");
      unrelated.push({ kind: "skill", id: newSkillId, deletePath: `/api/skills/${newSkillId}` });
      for (const [kind, originalId] of [
        ["script", keptScriptId],
        ["schedule", nestedId],
        ["skill", skillId],
      ] as const) {
        const copy = unrelated.find((row) => row.kind === kind)!;
        expect(copy.id !== originalId, `${kind} name reuse retained the replacement ID`);
        await checkReplacement(ctx, kind, originalId, owner);
        await checkReplacement(ctx, kind, copy.id, null);
      }
      await installInlineBundle(
        ctx,
        {
          ...manifest,
          version: "7.0.0",
          assets: {
            ...manifest.assets,
            schedules: manifest.assets.schedules.filter(
              (schedule) => schedule.name !== `${name}-script`,
            ),
          },
        },
        files(4),
      );
      expect(
        !ctx.db.get(
          sql`SELECT id FROM extension_assets WHERE "extensionId" = ${id} AND "assetId" = ${nestedId}`,
        ),
        "dropped replacement retains no package tracking",
      );
      expect(
        !!ctx.db.get(sql`SELECT id FROM scheduled_tasks WHERE id = ${nestedId}`),
        "dropped replacement preserves its exact ID",
      );
      await expectCallerReview(nestedId, "after dropping the package asset");
      await checkReplacement(ctx, "schedule", nestedId, null);
      for (const row of unrelated) await checkReplacement(ctx, row.kind, row.id, null);
      for (const action of ["disable", "enable", "disable"])
        expectStatus(
          await ctx.api("POST", `/api/extensions/${id}/${action}`),
          [200],
          "toggle package",
        );
      expect(
        asRecord((await ctx.api("GET", `/api/workflows/${recreatedId}`)).json).enabled === false,
        "package toggled an unrelated replacement",
      );
      expect(
        ctx.db.get<{ n: number }>(sql`SELECT COUNT(*) AS n FROM agents`)!.n === agentCount,
        "package created a runtime agent",
      );
      expectStatus(await ctx.api("DELETE", `/api/extensions/${id}`), [200], "uninstall package");
      extensionId = undefined;
      await checkReplacement(ctx, "script", keptScriptId, null);
      await checkReplacement(ctx, "skill", skillId, null);
      await checkReplacement(ctx, "workflow", recreatedId, null);
      for (const row of unrelated) await checkReplacement(ctx, row.kind, row.id, null);
      await expectCallerReview(nestedId, "after uninstall");
      expect(
        ctx.db.get<{ source: string }>(sql`SELECT source FROM scripts WHERE id = ${keptScriptId}`)
          ?.source === script(99),
        "uninstall removed preserved script",
      );
      expectStatus(
        await ctx.api("GET", `/api/workflows/${recreatedId}`),
        [200],
        "uninstall preserved unrelated workflow",
      );
      expect(
        !ctx.db.get(sql`SELECT id FROM scheduled_tasks WHERE id = ${scheduleId}`),
        "uninstall retained managed schedule",
      );
    } finally {
      try {
        if (extensionId) {
          await ctx.api("POST", `/api/extensions/${extensionId}/disable`);
          await ctx.api("DELETE", `/api/extensions/${extensionId}`);
        }
        if (replacementWorkflowId)
          await ctx.api("DELETE", `/api/workflows/${replacementWorkflowId}`);
        if (keptScriptId)
          await ctx.api("DELETE", `/api/scripts/${keptScriptName}?scope=global`, { agentId: lead });
        if (detachedScheduleId) await ctx.api("DELETE", `/api/schedules/${detachedScheduleId}`);
        if (replacedSkillId) await ctx.api("DELETE", `/api/skills/${replacedSkillId}`);
        for (const row of unrelated.reverse())
          await ctx.api("DELETE", row.deletePath, { agentId: lead });
        await retireAgent(ctx, lead);
        await ctx.api("DELETE", `/api/config/${flag}`);
      } finally {
        await fixture.stop();
      }
    }
  },
};
