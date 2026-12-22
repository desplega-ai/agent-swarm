import { bundleContentHash, canonicalFiles, computeContentHash } from "@desplega/extensions/hashes";
import { ExtensionManifestSchema } from "@desplega/extensions/schemas";
import { editDbFixture, loadDbFixture, sql } from "../db";
import { asRecord, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario } from "../run";
import { adminToken, installInline } from "./extension-helpers";

/**
 * Full task content in extension hooks (`task-content-read`), through the running API:
 * - One-time boot grant: principal-mode extensions already installed before deploy (active and
 *   stored versions) receive `task-content-read` once with `seed_state` marker
 *   `extension-task-content-grant-v1 = "complete"`, and keep full content without admin action.
 * - Second boot: when the marker is already complete, a boot does not grant `task-content-read`
 *   to an extension whose grant was removed.
 * - Legacy mode: unchanged, always receives full task content without any grant.
 * - New admin install: install is consent, so `task-content-read` is detected by the scan,
 *   auto-granted, and visible in `GET /api/extensions/{id}/runtime-grants`.
 * - Without the grant (principal mode): the hook still runs and receives only the reduced task
 *   (structural fields kept; text, title, output, failureReason, requester, metadata omitted, never
 *   empty strings), while `pre.task.create` still receives `description`.
 * - Upgrade: carries `task-content-read` over when the active version holds it, and does not
 *   restore it after an admin removed it.
 * - Types: the probe reads task content as `string` with no guard, as extensions released before
 *   this grant do. Install type-checks the code, so a narrower hook type refuses every install here.
 */

type Json = Record<string, unknown>;

function recorderHooks(mark: string, label: string): string {
  return `import type { SwarmExtension } from "swarm-extension";

const cut = (text: string): string => text.slice(0, 40);

const extension: SwarmExtension = (api) => {
  api.on("pre.task.create", async (event, ctx) => {
    if (!event.description.includes("${mark}")) return;
    await ctx.state.set("create:${label}", { description: event.description });
  });
  api.on("post.task.created", async (event, ctx) => {
    if (!event.task.tags.includes("${mark}")) return;
    const taskText: string = event.task.task;
    const contentProbe = taskText ?? null;
    await ctx.state.set("created:${label}:" + event.task.id, {
      task: event.task,
      hasTaskText: "task" in event.task,
      hasTitle: "title" in event.task,
      hasRequester: "requestedByUserId" in event.task,
      hasMetadata: "metadata" in event.task,
      contentProbe,
    });
  });
  api.on("post.task.completed", async (event, ctx) => {
    if (!event.task.tags.includes("${mark}")) return;
    const output: string = event.output;
    const outputProbe = output ?? null;
    await ctx.state.set("completed:${label}:" + event.task.id, {
      task: event.task,
      output: event.output,
      hasTaskText: "task" in event.task,
      hasOutput: "output" in event,
      hasTaskOutput: "output" in event.task,
      outputProbe,
    });
  });
  api.on("post.task.failed", (event) => {
    if (event.task.tags.includes("${mark}")) cut(event.failureReason);
  });
};

export default extension;
`;
}

function makeExtensionDef(name: string, version: string, mark: string, label: string) {
  return {
    manifest: {
      name,
      description: `Task content probe ${label}`,
      version,
      runtime: "api" as const,
      assets: { hooks: "hooks.ts" },
    },
    files: { "hooks.ts": recorderHooks(mark, label) },
  };
}

function seedExtensionRow(
  db: Parameters<Parameters<typeof editDbFixture>[2]>[0],
  opts: {
    id: string;
    name: string;
    identityMode: "legacy" | "principal";
    versions: Array<{ manifest: Record<string, unknown>; files: Record<string, string> }>;
    activeVersion: number;
    enabled: boolean;
  },
  now: string,
) {
  const prepared = opts.versions.map((v) => {
    const manifest = ExtensionManifestSchema.parse(v.manifest);
    const files = canonicalFiles(v.files);
    return {
      manifest,
      files,
      manifestJson: JSON.stringify(manifest),
      contentHash: bundleContentHash(manifest, files),
    };
  });
  const active = prepared[opts.activeVersion - 1]!;
  const latest = prepared.at(-1)!;
  db.run(
    `INSERT INTO extensions (
      id, name, description, runtime, manifestJson, contentHash, version, activeVersion,
      enabled, priority, configJson, status, consecutiveFailures, identityMode, createdAt, updatedAt
    ) VALUES (?, ?, ?, 'api', ?, ?, ?, ?, ?, 100, '{}', ?, 0, ?, ?, ?)`,
    [
      opts.id,
      opts.name,
      active.manifest.description,
      active.manifestJson,
      latest.contentHash,
      prepared.length,
      opts.activeVersion,
      opts.enabled ? 1 : 0,
      opts.enabled ? "enabled" : "disabled",
      opts.identityMode,
      now,
      now,
    ],
  );
  prepared.forEach((v, idx) => {
    db.run(
      `INSERT INTO extension_versions (
        id, extensionId, version, manifestJson, filesJson, contentHash, changedAt, identityMode
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        `${opts.id}-v${idx + 1}`,
        opts.id,
        idx + 1,
        v.manifestJson,
        JSON.stringify(v.files),
        v.contentHash,
        now,
        opts.identityMode,
      ],
    );
  });
  for (const [filePath, content] of Object.entries(active.files)) {
    db.run(
      `INSERT INTO extension_files (id, extensionId, path, content, contentHash)
       VALUES (?, ?, ?, ?, ?)`,
      [crypto.randomUUID(), opts.id, filePath, content, computeContentHash(content)],
    );
  }
}

export const extensionTaskContentGrant: Scenario = {
  name: "extension-task-content-grant",
  order: 170.76,
  async run(ctx) {
    const mark = `taskgrant${ctx.nonce}`.toLowerCase().replace(/[^a-z0-9]/g, "");
    const now = "2026-12-21T00:00:00.000Z";
    const preKeepId = `e2e-tc-keep-${mark}`;
    const preKeepName = `e2e-tc-keep-${mark}`;
    const preRevokeId = `e2e-tc-revoke-${mark}`;
    const preRevokeName = `e2e-tc-revoke-${mark}`;
    const legacyId = `e2e-tc-legacy-${mark}`;
    const legacyName = `e2e-tc-legacy-${mark}`;

    const baseDb = await loadDbFixture("base-db");
    const firstBootFixture = editDbFixture(
      baseDb,
      `ext-task-content-${mark}`,
      (db) => {
        seedExtensionRow(
          db,
          {
            id: preKeepId,
            name: preKeepName,
            identityMode: "principal",
            versions: [makeExtensionDef(preKeepName, "1.0.0", mark, "keep-v1")],
            activeVersion: 1,
            enabled: true,
          },
          now,
        );
        seedExtensionRow(
          db,
          {
            id: preRevokeId,
            name: preRevokeName,
            identityMode: "principal",
            versions: [
              makeExtensionDef(preRevokeName, "1.0.0", mark, "revoke-v1"),
              makeExtensionDef(preRevokeName, "1.1.0", mark, "revoke-v2"),
            ],
            activeVersion: 1,
            enabled: true,
          },
          now,
        );
        seedExtensionRow(
          db,
          {
            id: legacyId,
            name: legacyName,
            identityMode: "legacy",
            versions: [makeExtensionDef(legacyName, "1.0.0", mark, "legacy-v1")],
            activeVersion: 1,
            enabled: true,
          },
          now,
        );
      },
      { migrate: true },
    );

    const sut = await ctx.startFixtureSut(firstBootFixture.fixture, {
      RBAC_ENABLED: "true",
      EXTENSION_ALLOW_INLINE_INSTALL: "true",
    });

    try {
      const admin = await adminToken(sut.api, `tc-admin-${mark}`);
      const worker = await sut.api("POST", "/api/agents", {
        body: { name: `tc-worker-${mark}`, isLead: false, status: "idle" },
      });
      expectStatus(worker, [200, 201], "register worker");
      const workerId = asString(asRecord(worker.json).id, "worker id");

      const legacyAgentId = asString(
        sut.db.get<{ agentId: string }>(
          sql`SELECT "agentId" FROM extensions WHERE id = ${legacyId}`,
        )?.agentId,
        "legacy extension agentId",
      );

      const readState = (namespace: string, extName: string, key: string): Json | undefined => {
        const row = sut.db.get<{ value: string }>(
          sql`SELECT value FROM kv_entries WHERE namespace = ${namespace} AND key = ${`ext:${extName}:${key}`}`,
        );
        return row ? (JSON.parse(row.value) as Json) : undefined;
      };

      const waitState = async (namespace: string, extName: string, key: string, label: string) => {
        const found = await pollUntil(
          () => readState(namespace, extName, key) !== undefined,
          15_000,
          100,
        );
        expect(found, `timed out waiting for ${label} (${namespace} / ${key})`);
        return readState(namespace, extName, key)!;
      };

      const createAndCompleteTask = async (suffix: string) => {
        const text = `Secret prompt ${mark} ${suffix}`;
        const output = `Secret output ${mark} ${suffix}`;
        const created = await sut.api("POST", "/api/tasks", {
          body: {
            task: text,
            title: `Secret title ${suffix}`,
            agentId: workerId,
            routingReason: "skill",
            routingNote: "task-content-read e2e",
            tags: [mark],
            requestedByUserId: admin.userId,
            metadata: { secretMeta: suffix },
          },
        });
        expectStatus(created, [201], `create task ${suffix}`);
        const taskId = asString(asRecord(created.json).id, `task id ${suffix}`);
        const claimed = await pollUntil(async () => {
          const pollRes = await sut.api("GET", "/api/poll", { agentId: workerId });
          expectStatus(pollRes, [200], `poll as worker ${suffix}`);
          const trigger = asRecord(pollRes.json).trigger;
          return (
            typeof trigger === "object" &&
            trigger !== null &&
            (trigger as Record<string, unknown>).taskId === taskId
          );
        }, 15_000);
        expect(claimed, `worker never claimed task ${suffix}`);
        expectStatus(
          await sut.api("POST", `/api/tasks/${taskId}/finish`, {
            agentId: workerId,
            body: { status: "completed", output },
          }),
          [200],
          `finish task ${suffix}`,
        );
        return { taskId, text, output };
      };

      // 1. One-time boot grant covered active and staged principal versions, not legacy.
      const markerRow = sut.db.get<{ seededHash: string }>(
        sql`SELECT "seededHash" FROM seed_state WHERE kind = 'maintenance' AND key = 'extension-task-content-grant-v1'`,
      );
      expect(
        markerRow?.seededHash === "complete",
        `unexpected marker: ${JSON.stringify(markerRow)}`,
      );

      const keepGrants = asRecord(
        (await sut.api("GET", `/api/extensions/${preKeepId}/runtime-grants`)).json,
      );
      expect(
        JSON.stringify(keepGrants.operations) === JSON.stringify(["task-content-read"]),
        `preexisting keep grants: ${JSON.stringify(keepGrants)}`,
      );
      const revokeGrants = asRecord(
        (await sut.api("GET", `/api/extensions/${preRevokeId}/runtime-grants`)).json,
      );
      expect(
        JSON.stringify(revokeGrants.operations) === JSON.stringify(["task-content-read"]) &&
          JSON.stringify(asRecord(revokeGrants.staged).operations) ===
            JSON.stringify(["task-content-read"]),
        `preexisting active+staged grants: ${JSON.stringify(revokeGrants)}`,
      );
      const legacyGrants = asRecord(
        (await sut.api("GET", `/api/extensions/${legacyId}/runtime-grants`)).json,
      );
      expect(
        JSON.stringify(legacyGrants.operations) === "[]",
        `legacy extension should stay untouched: ${JSON.stringify(legacyGrants)}`,
      );

      // 2. Fresh admin install detects task-content-read and auto-grants it.
      const freshName = `e2e-tc-fresh-${mark}`;
      const freshInstallRes = await sut.api("POST", "/api/extensions/install", {
        apiKey: admin.token,
        body: makeExtensionDef(freshName, "1.0.0", mark, "fresh-v1"),
      });
      expectStatus(freshInstallRes, [200], "admin installs fresh extension");
      const freshInstall = asRecord(freshInstallRes.json);
      const freshId = asString(asRecord(freshInstall.extension).id, "fresh extension id");
      expect(
        JSON.stringify(freshInstall.autoGranted) === JSON.stringify(["task-content-read"]) &&
          JSON.stringify(asRecord(freshInstall.runtimeOperations).used) ===
            JSON.stringify(["task-content-read"]),
        `fresh admin install grants: ${JSON.stringify(freshInstall)}`,
      );
      expectStatus(
        await sut.api("POST", `/api/extensions/${freshId}/enable`),
        [200],
        "enable fresh extension",
      );

      // With grants: preKeep, preRevoke, fresh, and legacy all receive full task content.
      const t1 = await createAndCompleteTask("with-grant");
      for (const [ns, name, label] of [
        [`extension:${preKeepId}`, preKeepName, "keep-v1"],
        [`extension:${preRevokeId}`, preRevokeName, "revoke-v1"],
        [`extension:${freshId}`, freshName, "fresh-v1"],
        [`task:agent:${legacyAgentId}`, legacyName, "legacy-v1"],
      ] as const) {
        const createdRec = await waitState(
          ns,
          name,
          `created:${label}:${t1.taskId}`,
          `${label} created`,
        );
        const completedRec = await waitState(
          ns,
          name,
          `completed:${label}:${t1.taskId}`,
          `${label} completed`,
        );
        expect(
          createdRec.hasTaskText === true &&
            createdRec.contentProbe === t1.text &&
            createdRec.hasMetadata === true &&
            createdRec.hasRequester === true,
          `${label} created payload missing content: ${JSON.stringify(createdRec)}`,
        );
        expect(
          completedRec.hasOutput === true && completedRec.outputProbe === t1.output,
          `${label} completed payload missing output: ${JSON.stringify(completedRec)}`,
        );
      }

      // 3. Remove task-content-read from fresh and preRevoke: hooks still run with reduced task,
      //    removing clears staged v2 of preRevoke too, pre.task.create stays intact, and legacy stays full.
      for (const id of [freshId, preRevokeId]) {
        const g = asRecord((await sut.api("GET", `/api/extensions/${id}/runtime-grants`)).json);
        expectStatus(
          await sut.api("PATCH", `/api/extensions/${id}/runtime-grants`, {
            apiKey: admin.token,
            body: {
              version: g.activeVersion,
              contentHash: g.activeContentHash,
              remove: ["task-content-read"],
            },
          }),
          [200],
          `remove task-content-read from ${id}`,
        );
      }
      const revokeAfterPatch = asRecord(
        (await sut.api("GET", `/api/extensions/${preRevokeId}/runtime-grants`)).json,
      );
      expect(
        JSON.stringify(revokeAfterPatch.operations) === "[]" &&
          JSON.stringify(asRecord(revokeAfterPatch.staged).operations) === "[]",
        `removing task-content-read did not clear staged v2: ${JSON.stringify(revokeAfterPatch)}`,
      );

      const t2 = await createAndCompleteTask("without-grant");
      for (const [ns, name, label] of [
        [`extension:${freshId}`, freshName, "fresh-v1"],
        [`extension:${preRevokeId}`, preRevokeName, "revoke-v1"],
      ] as const) {
        const createdRec = await waitState(
          ns,
          name,
          `created:${label}:${t2.taskId}`,
          `${label} reduced created`,
        );
        const completedRec = await waitState(
          ns,
          name,
          `completed:${label}:${t2.taskId}`,
          `${label} reduced completed`,
        );
        const createRec = await waitState(ns, name, `create:${label}`, `${label} pre.task.create`);
        const taskObj = asRecord(createdRec.task);
        expect(
          taskObj.id === t2.taskId &&
            taskObj.agentId === workerId &&
            Array.isArray(taskObj.tags) &&
            taskObj.tags.includes(mark) &&
            typeof taskObj.createdAt === "string",
          `${label} missing reduced fields: ${JSON.stringify(taskObj)}`,
        );
        expect(
          createdRec.hasTaskText === false &&
            createdRec.hasTitle === false &&
            createdRec.hasRequester === false &&
            createdRec.hasMetadata === false &&
            createdRec.contentProbe === null,
          `${label} leaked created task content: ${JSON.stringify(createdRec)}`,
        );
        expect(
          completedRec.hasTaskText === false &&
            completedRec.hasOutput === false &&
            completedRec.hasTaskOutput === false &&
            completedRec.outputProbe === null,
          `${label} leaked completed output: ${JSON.stringify(completedRec)}`,
        );
        expect(
          String(createRec.description).includes(mark),
          `${label} pre.task.create lost description: ${JSON.stringify(createRec)}`,
        );
      }
      // Legacy still sees full content unchanged.
      const legacyAfter = await waitState(
        `task:agent:${legacyAgentId}`,
        legacyName,
        `completed:legacy-v1:${t2.taskId}`,
        "legacy completed after principal revoke",
      );
      expect(
        legacyAfter.hasOutput === true && legacyAfter.outputProbe === t2.output,
        `legacy changed after principal revoke: ${JSON.stringify(legacyAfter)}`,
      );

      // 4. Upgrade carries task-content-read for preKeep (even without admin consent), and does
      //    NOT restore it for preRevoke where an admin removed it.
      const upgradedKeep = await installInline(
        sut.api,
        makeExtensionDef(preKeepName, "2.0.0", mark, "keep-v2"),
      );
      expect(
        asRecord(upgradedKeep.extension).version === 2 &&
          asRecord(upgradedKeep.extension).activeVersion === 2,
        `preKeep upgrade did not activate seamlessly: ${JSON.stringify(upgradedKeep)}`,
      );
      const keepV2Grants = asRecord(
        (await sut.api("GET", `/api/extensions/${preKeepId}/runtime-grants`)).json,
      );
      expect(
        keepV2Grants.activeVersion === 2 &&
          JSON.stringify(keepV2Grants.operations) === JSON.stringify(["task-content-read"]),
        `preKeep v2 did not keep task-content-read: ${JSON.stringify(keepV2Grants)}`,
      );

      const upgradedRevoked = await installInline(
        sut.api,
        makeExtensionDef(preRevokeName, "2.0.0", mark, "revoke-v3"),
      );
      expect(
        asRecord(upgradedRevoked.extension).version === 3 &&
          asRecord(upgradedRevoked.extension).activeVersion === 1,
        `revoked extension should stay staged without admin consent: ${JSON.stringify(upgradedRevoked)}`,
      );
      const revokedGrantsAfter = asRecord(
        (await sut.api("GET", `/api/extensions/${preRevokeId}/runtime-grants`)).json,
      );
      expect(
        JSON.stringify(asRecord(revokedGrantsAfter.staged).operations) === "[]",
        `removed grant must not carry over to v3: ${JSON.stringify(revokedGrantsAfter)}`,
      );

      // Verify upgraded preKeep v2 still receives full task content.
      const t3 = await createAndCompleteTask("after-upgrade");
      const keepV2Completed = await waitState(
        `extension:${preKeepId}`,
        preKeepName,
        `completed:keep-v2:${t3.taskId}`,
        "keep-v2 completed",
      );
      expect(
        keepV2Completed.hasTaskText === true &&
          keepV2Completed.hasOutput === true &&
          keepV2Completed.outputProbe === t3.output,
        `keep-v2 lost content after upgrade: ${JSON.stringify(keepV2Completed)}`,
      );
    } finally {
      await sut.stop();
    }

    // 5. Second boot with completion marker already set does not restore a removed grant.
    const secondBootId = `e2e-tc-second-${mark}`;
    const secondBootName = `e2e-tc-second-${mark}`;
    const secondBootFixture = editDbFixture(
      baseDb,
      `ext-task-content-second-${mark}`,
      (db) => {
        seedExtensionRow(
          db,
          {
            id: secondBootId,
            name: secondBootName,
            identityMode: "principal",
            versions: [makeExtensionDef(secondBootName, "1.0.0", mark, "second-v1")],
            activeVersion: 1,
            enabled: true,
          },
          now,
        );
        db.run(
          `INSERT INTO seed_state (kind, key, seededHash, seededAt)
           VALUES ('maintenance', 'extension-task-content-grant-v1', 'complete', ?)`,
          [now],
        );
      },
      { migrate: true },
    );
    const sut2 = await ctx.startFixtureSut(secondBootFixture.fixture, { RBAC_ENABLED: "true" });
    try {
      const grants = asRecord(
        (await sut2.api("GET", `/api/extensions/${secondBootId}/runtime-grants`)).json,
      );
      expect(
        JSON.stringify(grants.operations) === "[]",
        `second boot restored task-content-read: ${JSON.stringify(grants)}`,
      );
    } finally {
      await sut2.stop();
    }
  },
};
