import { bundleContentHash, canonicalFiles, computeContentHash } from "@desplega/extensions/hashes";
import { ExtensionManifestSchema } from "@desplega/extensions/schemas";
import { type DbFixture, editDbFixture, sql } from "../db";
import { type ApiClient, asRecord, asString, expect, expectStatus } from "../http";
import type { FixtureSut, Scenario, ScenarioContext } from "../run";
import { legacyExtensionsFixture } from "./extension-helpers";
import { getRunDetail, outputOf, stepOf, waitForRun } from "./workflow-helpers";

/**
 * An inline `script` node runs code from the workflow definition as a process of the API, with
 * no extension identity, grants or run slots. A package that runs as its extension (principal
 * mode) cannot ship one:
 * - an install and an upgrade with such a node, at the top level, in a `foreach` body or as a
 *   validation executor, fail with 400 `extension_validation_failed` that names each node and
 *   the fix (a package script in a `swarm-script` node);
 * - an activation of a stored version with such a node fails the same way, and the active version
 *   stays;
 * - a package installed before this check (planted in the fixture) runs the workflow, and the
 *   node fails with a clear error and no script output. A required script validator of a notify
 *   step halts it: one message, a failed run, and the refusal in the step error (the unit test
 *   src/tests/extension-inline-script-nodes.test.ts proves that no process starts).
 * Controls run the node as before: the same workflow after a detach, a legacy installation (its
 * reinstall adds the asset and is not refused), and a person's workflow.
 */

type Json = Record<string, unknown>;
type Node = Json & { id: string; type: string };

const REFUSED_RUN = "cannot run an inline script node, so no process was started";
/** The `general` channel that every swarm seeds. */
const GENERAL_CHANNEL = "00000000-0000-4000-8000-000000000001";
const FIX = "run it from a swarm-script node";

const echo = (text: string): Node => ({
  id: "shell",
  type: "script",
  config: { runtime: "bash", script: `echo ${text}` },
});
const foreachBody: Node = {
  id: "fan",
  type: "foreach",
  config: {
    over: [{ id: "a" }],
    itemKey: "id",
    body: { type: "script", config: { runtime: "bash", script: "echo body" } },
  },
};
const validator: Node = {
  id: "checked",
  type: "property-match",
  config: { conditions: [{ field: "trigger.kind", op: "neq", value: "never" }] },
  validation: {
    executor: "script",
    config: { runtime: "bash", script: "echo validator" },
    mustPass: true,
  },
};

/**
 * A package with the workflow `<name>-flow` of `nodes`, the workflow `<name>-tell` of `tell` when
 * given, and `schedules`. No hooks.
 */
function bundle(
  name: string,
  version: string,
  nodes: Node[],
  extra: { schedules?: Json[]; tell?: Node[] } = {},
) {
  const flows: Record<string, Node[]> = {
    flow: nodes,
    ...(extra.tell ? { tell: extra.tell } : {}),
  };
  return {
    manifest: {
      name,
      description: "Inline script node probe",
      version,
      runtime: "api",
      assets: {
        workflows: Object.keys(flows).map((flow) => ({ file: `workflows/${flow}.json` })),
        ...(extra.schedules ? { schedules: extra.schedules } : {}),
      },
    },
    files: Object.fromEntries(
      Object.entries(flows).map(([flow, flowNodes]) => [
        `workflows/${flow}.json`,
        JSON.stringify({ name: `${name}-${flow}`, definition: { nodes: flowNodes } }),
      ]),
    ),
  };
}

type Bundle = ReturnType<typeof bundle>;

/**
 * A principal-mode installation with version 1 active and version 2 stored, and the workflows of
 * version 1 (`workflowIds`, by file stem) installed as its managed assets: what a release before
 * this check left. The boot
 * marker of the asset hash conversion is set, as on every swarm that ran migration 461, so the
 * planted row stays `managed`.
 */
function plantPrincipal(
  base: DbFixture,
  name: string,
  p: { id: string; workflowIds: Record<string, string>; active: Bundle; staged: Bundle },
): DbFixture {
  const now = "2026-12-20T00:00:00.000Z";
  return editDbFixture(base, name, (db) => {
    const versions = [p.active, p.staged].map((b) => {
      const manifest = ExtensionManifestSchema.parse(b.manifest);
      const files = canonicalFiles(b.files);
      return { manifest, files, hash: bundleContentHash(manifest, files) };
    });
    const newest = versions[1]!;
    db.run(
      `INSERT INTO extensions (id, name, description, runtime, manifestJson, contentHash, version, activeVersion, enabled, priority, configJson, status, consecutiveFailures, identityMode, createdAt, updatedAt)
       VALUES (?, ?, ?, 'api', ?, ?, 2, 1, 1, 100, '{}', 'enabled', 0, 'principal', ?, ?)`,
      [
        p.id,
        p.active.manifest.name,
        newest.manifest.description,
        JSON.stringify(newest.manifest),
        newest.hash,
        now,
        now,
      ],
    );
    versions.forEach((version, index) => {
      db.run(
        `INSERT INTO extension_versions (id, extensionId, version, manifestJson, filesJson, contentHash, changedAt, identityMode)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'principal')`,
        [
          `${p.id}-v${index + 1}`,
          p.id,
          index + 1,
          JSON.stringify(version.manifest),
          JSON.stringify(version.files),
          version.hash,
          now,
        ],
      );
    });
    for (const [path, content] of Object.entries(newest.files)) {
      db.run(
        `INSERT INTO extension_files (id, extensionId, path, content, contentHash) VALUES (?, ?, ?, ?, ?)`,
        [`${p.id}-${path}`, p.id, path, content, computeContentHash(content)],
      );
    }
    for (const [flow, workflowId] of Object.entries(p.workflowIds)) {
      const workflow = JSON.parse(p.active.files[`workflows/${flow}.json`] ?? "{}") as Json;
      db.run(
        `INSERT INTO workflows (id, name, description, enabled, definition, triggers, createdAt, lastUpdatedAt)
         VALUES (?, ?, 'Installed before the check', 1, ?, '[]', ?, ?)`,
        [workflowId, workflow.name as string, JSON.stringify(workflow.definition), now, now],
      );
      db.run(
        `INSERT INTO extension_assets (id, extensionId, kind, assetId, name, seededHash, state, createdAt, updatedAt)
         VALUES (?, ?, 'workflow', ?, ?, 'planted', 'managed', ?, ?)`,
        [`${p.id}-${flow}`, p.id, workflowId, workflow.name as string, now, now],
      );
    }
    db.run(
      `INSERT OR REPLACE INTO seed_state (kind, key, seededHash) VALUES ('maintenance', 'extension-asset-hash-v2', 'complete')`,
    );
  }).fixture;
}

function expectRefused(response: Awaited<ReturnType<ApiClient>>, nodes: string, label: string) {
  expectStatus(response, [400], label);
  const body = asRecord(response.json);
  const diagnostics = Array.isArray(body.diagnostics) ? body.diagnostics.map(String) : [];
  // One diagnostic: a schedule that targets the refused workflow adds no second one.
  expect(
    body.error === "extension_validation_failed" &&
      diagnostics.length === 1 &&
      diagnostics[0]!.includes(`node ${nodes} runs an inline script`) &&
      diagnostics[0]!.includes(FIX),
    `${label}: ${response.text.slice(0, 600)}`,
  );
}

async function runFlow(sut: FixtureSut, ctx: ScenarioContext, workflowId: string, wanted: string) {
  const fctx: ScenarioContext = { ...ctx, api: sut.api, db: sut.db };
  const triggered = await sut.api("POST", `/api/workflows/${workflowId}/trigger`, { body: {} });
  expectStatus(triggered, [201], `trigger workflow ${workflowId}`);
  const runId = asString(asRecord(triggered.json).runId, "run id");
  await waitForRun(fctx, runId, ["completed", "failed"]);
  const detail = await getRunDetail(fctx, runId);
  expect(
    detail.run.status === wanted,
    `run ${runId} is ${String(detail.run.status)}, not ${wanted}: ${JSON.stringify(detail.steps)}`,
  );
  return detail;
}

export const extensionInlineScriptNodes: Scenario = {
  name: "extension-inline-script-nodes",
  order: 170.8,
  async run(ctx) {
    const mark = `inl${ctx.nonce}`.toLowerCase().replace(/[^a-z0-9]/g, "");
    const pre = `e2e-${mark}-pre`;
    const old = `e2e-${mark}-old`;
    const preId = `pre-${mark}`;
    const oldId = `old-${mark}`;
    const preFlowId = crypto.randomUUID();
    const preTellId = crypto.randomUUID();
    const said = (who: string) => `ran-${who}-${mark}`;
    // A notify step with a required script validator that may retry twice.
    const told = `told-${mark}`;
    const tell: Node = {
      id: "tell",
      type: "notify",
      config: { channel: "swarm", target: GENERAL_CHANNEL, template: told },
      validation: {
        executor: "script",
        config: { runtime: "bash", script: "true" },
        mustPass: true,
        retry: { maxRetries: 2, strategy: "static", baseDelayMs: 0, maxDelayMs: 0 },
      },
    };

    const legacy = bundle(old, "1.0.0", [echo(said("legacy"))]);
    const base = await legacyExtensionsFixture(`extension-inline-script-nodes-${mark}`, [
      { id: oldId, name: old, ...legacy, enabled: true },
    ]);
    const fixture = plantPrincipal(base, `extension-inline-script-nodes-${mark}-pre`, {
      id: preId,
      workflowIds: { flow: preFlowId, tell: preTellId },
      active: bundle(pre, "1.0.0", [echo(said("pre"))], { tell: [tell] }),
      staged: bundle(pre, "2.0.0", [validator]),
    });
    const sut = await ctx.startFixtureSut(fixture, { EXTENSION_ALLOW_INLINE_INSTALL: "true" });
    try {
      const record = async (id: string) =>
        asRecord(asRecord((await sut.api("GET", `/api/extensions/${id}`)).json).extension);

      // ---------------------------------------------------------------- install and upgrade refuse it
      const fresh = `e2e-${mark}-fresh`;
      expectRefused(
        await sut.api("POST", "/api/extensions/install", {
          body: bundle(
            fresh,
            "1.0.0",
            [{ ...echo("top"), next: "fan" }, { ...foreachBody, next: "checked" }, validator],
            {
              schedules: [
                { name: `${fresh}-tick`, workflow: `${fresh}-flow`, cronExpression: "0 3 1 1 *" },
              ],
            },
          ),
        }),
        '"shell", "fan", "checked"',
        "install a package with inline script nodes",
      );
      expect(
        !sut.db.get(sql`SELECT id FROM extensions WHERE name = ${fresh}`),
        "a refused install wrote an extension",
      );
      expectRefused(
        await sut.api("POST", "/api/extensions/install", {
          body: bundle(pre, "3.0.0", [foreachBody]),
        }),
        '"fan"',
        "upgrade a package to a foreach body script",
      );

      // ---------------------------------------------------------------- activation refuses it
      expectRefused(
        await sut.api("POST", `/api/extensions/${preId}/activate-version`, {
          body: { version: 2 },
        }),
        '"checked"',
        "activate a stored version with a validation script",
      );
      const kept = await record(preId);
      expect(
        kept.identityMode === "principal" && kept.version === 2 && kept.activeVersion === 1,
        `the refusals changed the installation: ${JSON.stringify(kept)}`,
      );

      // ---------------------------------------------------------------- a run fails closed
      const refused = stepOf(await runFlow(sut, ctx, preFlowId, "failed"), "shell");
      expect(
        String(refused.error).includes(REFUSED_RUN) &&
          !JSON.stringify(refused.output ?? {}).includes(said("pre")),
        `the installed package's node: ${JSON.stringify(refused)}`,
      );

      // A refused required validator halts its step: the notify step posts once, never again.
      const halted = stepOf(await runFlow(sut, ctx, preTellId, "failed"), "tell");
      const posts = sut.db.get<{ n: number }>(
        sql`SELECT COUNT(*) AS n FROM channel_messages WHERE content = ${told}`,
      );
      expect(
        posts?.n === 1 &&
          String(halted.error).includes("Validation failed (mustPass)") &&
          String(halted.error).includes(REFUSED_RUN),
        `the validated notify step: ${posts?.n} posts, ${JSON.stringify(halted)}`,
      );

      // ---------------------------------------------------------------- controls run it as before
      expectStatus(
        await sut.api("POST", `/api/assets/workflow/${preFlowId}/detach`),
        [200],
        "detach the package workflow",
      );
      const detached = outputOf(await runFlow(sut, ctx, preFlowId, "completed"), "shell");
      expect(detached.stdout === said("pre"), `detached run: ${JSON.stringify(detached)}`);

      const reinstalled = await sut.api("POST", "/api/extensions/install", { body: legacy });
      expectStatus(reinstalled, [200], "reinstall the legacy package, which adds its workflow");
      expect(
        asRecord(asRecord(reinstalled.json).extension).identityMode === "legacy",
        `the legacy package left legacy mode: ${reinstalled.text.slice(0, 300)}`,
      );
      for (const action of ["disable", "enable"]) {
        expectStatus(
          await sut.api("POST", `/api/extensions/${oldId}/${action}`),
          [200],
          `${action} the legacy package`,
        );
      }
      const oldFlowId = asString(
        sut.db.get<{ id: string }>(sql`SELECT id FROM workflows WHERE name = ${`${old}-flow`}`)?.id,
        "legacy workflow id",
      );
      const legacyRun = outputOf(await runFlow(sut, ctx, oldFlowId, "completed"), "shell");
      expect(legacyRun.stdout === said("legacy"), `legacy run: ${JSON.stringify(legacyRun)}`);

      const created = await sut.api("POST", "/api/workflows", {
        body: { name: `e2e-${mark}-person`, definition: { nodes: [echo(said("person"))] } },
      });
      expectStatus(created, [201], "a person creates a workflow with the same node");
      const personRun = outputOf(
        await runFlow(
          sut,
          ctx,
          asString(asRecord(created.json).id, "person workflow id"),
          "completed",
        ),
        "shell",
      );
      expect(personRun.stdout === said("person"), `person run: ${JSON.stringify(personRun)}`);
    } finally {
      await sut.stop();
    }
  },
};
