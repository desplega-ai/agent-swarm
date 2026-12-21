import { type SqlQuery, sql } from "../db";
import { asRecord, asString, expect, expectStatus } from "../http";
import type { Scenario } from "../run";
import { adminToken, grantActiveVersion, installInline } from "./extension-helpers";
import { Cleanup, registerLead } from "./platformb-helpers";

/**
 * A repeated install of the content that is already installed and active writes nothing, and an
 * API restart writes nothing to it either: every row of the extension, its versions, files,
 * grants, runs and assets stays identical, timestamps included. A detached script that an
 * operator edited stays theirs, and new settings with the same content are stored.
 */

const HOOKS = `import type { SwarmExtension } from "swarm-extension";

const extension: SwarmExtension = (api) => {
  api.on("post.task.created", async (event, ctx) => {
    // Never true: the call is here so that the extension uses a granted operation.
    if (event.task.id === "none") await ctx.swarm.task_send({ task: "never sent" });
  });
};

export default extension;
`;

const SCRIPT = `import { z } from "zod";

export const argsSchema = z.object({ label: z.string().optional() });

export default async function collect(args: { label?: string }) {
  return { label: args.label ?? "none" };
}
`;

const OPERATOR_SCRIPT = `export default async function collect() {
  return { label: "operator" };
}
`;

function bundle(name: string) {
  return {
    manifest: {
      name,
      description: "Unchanged install probe",
      version: "1.0.0",
      runtime: "api",
      assets: {
        hooks: "hooks.ts",
        scripts: [{ name: `${name}-collect`, file: "scripts/collect.ts", description: "Collect" }],
        workflows: [{ file: "workflows/report.yaml" }],
        // Early on 1 January: never due while the suite runs.
        schedules: [
          { name: `${name}-script`, script: `${name}-collect`, cronExpression: "0 3 1 1 *" },
          { name: `${name}-flow`, workflow: `${name}-report`, cronExpression: "0 4 1 1 *" },
        ],
        skills: [{ dir: `skills/${name}-guide` }],
      },
    },
    files: {
      "hooks.ts": HOOKS,
      "scripts/collect.ts": SCRIPT,
      "workflows/report.yaml": `name: ${name}-report
description: Collect on demand
definition:
  nodes:
    - id: collect
      type: swarm-script
      config:
        scriptName: ${name}-collect
        scope: global
`,
      [`skills/${name}-guide/SKILL.md`]: `---
name: ${name}-guide
description: How to read the report
---

Read the report.
`,
      [`skills/${name}-guide/files/sample.json`]: '{"completed": 1}',
    },
  };
}

export const extensionUnchangedInstall: Scenario = {
  name: "extension-unchanged-install",
  order: 170.77,
  async run(ctx) {
    const name = `e2e-same-${ctx.nonce}`.toLowerCase().replace(/[^a-z0-9-]/g, "");
    const cleanup = new Cleanup();
    await cleanup.around(async () => {
      const flag = await ctx.api("PUT", "/api/config", {
        body: { scope: "global", key: "EXTENSION_ALLOW_INLINE_INSTALL", value: "true" },
      });
      expectStatus(flag, [200, 201], "allow inline install");
      const configId = asString(asRecord(flag.json).id, "config id");
      cleanup.add("delete config", () => ctx.api("DELETE", `/api/config/${configId}`));

      const installed = await installInline(ctx.api, bundle(name));
      const id = asString(asRecord(installed.extension).id, "extension id");
      cleanup.add("uninstall the extension", async () => {
        await ctx.api("POST", `/api/extensions/${id}/disable`);
        await ctx.api("DELETE", `/api/extensions/${id}`);
      });
      expectStatus(await ctx.api("POST", `/api/extensions/${id}/enable`), [200], "enable");
      const admin = await adminToken(ctx.api, `${name}-admin`);
      // People cannot be deleted: leave the extra admin without admin rights.
      cleanup.add("demote the admin", () =>
        ctx.api("PUT", `/api/users/${admin.userId}/roles`, { body: { roles: ["viewer"] } }),
      );
      await grantActiveVersion(ctx.api, admin, id, ["send-task"]);

      const like = `${name}-%`;
      const tables: Record<string, SqlQuery> = {
        extensions: sql`SELECT * FROM extensions WHERE id = ${id}`,
        versions: sql`SELECT * FROM extension_versions WHERE "extensionId" = ${id} ORDER BY id`,
        files: sql`SELECT * FROM extension_files WHERE "extensionId" = ${id} ORDER BY id`,
        grants: sql`SELECT * FROM extension_permissions WHERE "extensionId" = ${id} ORDER BY operation`,
        runs: sql`SELECT * FROM extension_runs WHERE "extensionId" = ${id} AND event NOT LIKE 'post.%' ORDER BY id`,
        assets: sql`SELECT * FROM extension_assets WHERE "extensionId" = ${id} ORDER BY id`,
        scripts: sql`SELECT * FROM scripts WHERE name LIKE ${like} ORDER BY id`,
        scriptVersions: sql`SELECT v.* FROM script_versions v JOIN scripts s ON s.id = v."scriptId" WHERE s.name LIKE ${like} ORDER BY v.id`,
        workflows: sql`SELECT * FROM workflows WHERE name LIKE ${like} ORDER BY id`,
        schedules: sql`SELECT * FROM scheduled_tasks WHERE name LIKE ${like} ORDER BY id`,
        skills: sql`SELECT * FROM skills WHERE name LIKE ${like} ORDER BY id`,
        skillFiles: sql`SELECT f.* FROM skill_files f JOIN skills s ON s.id = f."skillId" WHERE s.name LIKE ${like} ORDER BY f.id`,
      };
      const snapshot = () =>
        Object.fromEntries(
          Object.entries(tables).map(([table, query]) => [table, ctx.db.query(query)]),
        );
      const expectSame = (before: ReturnType<typeof snapshot>, label: string) => {
        const after = snapshot();
        for (const table of Object.keys(tables)) {
          expect((before[table]?.length ?? 0) > 0, `no ${table} row to compare`);
          expect(
            JSON.stringify(after[table]) === JSON.stringify(before[table]),
            `${label} wrote to ${table}: ${JSON.stringify(before[table])} -> ${JSON.stringify(after[table])}`,
          );
        }
      };

      const settled = snapshot();
      const again = await installInline(ctx.api, bundle(name));
      const { created, updated, skipped, deleted, detached } = asRecord(again.assets);
      expect(
        again.contentDeduped === true &&
          JSON.stringify([created, updated, skipped, deleted, detached]) === "[[],[],[],[],[]]",
        `the repeated install changed something: ${JSON.stringify(again.assets)}`,
      );
      expect(asRecord(again.extension).status === "enabled", "the repeated install turned it off");
      expectSame(settled, "the repeated install");

      await ctx.restartSut();
      expectSame(settled, "the restart");
      await installInline(ctx.api, bundle(name));
      expectSame(settled, "the repeated install after the restart");

      // A detached script that the operator edits stays theirs, and the install stays free of writes.
      const scriptRow = () =>
        ctx.db.get<{ id: string; source: string }>(
          sql`SELECT id, source FROM scripts WHERE name = ${`${name}-collect`}`,
        );
      const leadId = await registerLead(ctx, `${name}-lead`);
      const scriptId = asString(scriptRow()?.id, "script id");
      expectStatus(
        await ctx.api("POST", `/api/assets/script/${scriptId}/detach`),
        [200],
        "detach the script",
      );
      expectStatus(
        await ctx.api("POST", "/api/scripts/upsert", {
          agentId: leadId,
          body: {
            name: `${name}-collect`,
            scope: "global",
            source: OPERATOR_SCRIPT,
            description: "Operator copy",
            intent: "Operator copy",
          },
        }),
        [200, 201],
        "edit the detached script",
      );
      cleanup.add("delete the operator's script", () =>
        ctx.api("DELETE", `/api/scripts/${name}-collect?scope=global`, { agentId: leadId }),
      );
      const edited = snapshot();
      const kept = await installInline(ctx.api, bundle(name));
      expect(
        JSON.stringify(asRecord(kept.assets).skipped) ===
          JSON.stringify([{ kind: "script", name: `${name}-collect` }]),
        `the install did not skip the operator's script: ${JSON.stringify(kept.assets)}`,
      );
      expect(scriptRow()?.source === OPERATOR_SCRIPT, "the install replaced the operator's script");
      expectSame(edited, "the install over an operator's script");

      // New settings with the same content are stored.
      const retuned = await installInline(ctx.api, { ...bundle(name), priority: 42 });
      expect(asRecord(retuned.extension).priority === 42, "the new priority was not stored");
    });
  },
};
