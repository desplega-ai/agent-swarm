import { sql } from "../db";
import { asRecord, asString, expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { callTool, expectToolOk } from "./knowledge-helpers";
import { registerLead } from "./slack-helpers";
import { registerWorker } from "./workflow-helpers";

/**
 * Administrator runtime grants of an extension, through the running API.
 *
 * Anyone who reads extensions reads grants. With RBAC on, only an admin user changes them: a
 * viewer, a Lead and the operator key get 403. With RBAC off (a second API), the operator key
 * changes them and a Lead still gets 403. A grant binds to one stored version and its content
 * hash: an unknown operation is 400, a version that is not stored or a stale hash is 409. A
 * staged version keeps the active grants, and an admin prepares its own grants before
 * activating it: activation drops the old version's grants and keeps the prepared ones. A
 * rollback to version 1 does not bring its old grants back. Revoke deletes them all.
 *
 * Visible denials: an enabled hook that ignores a denied `ctx.swarm` call (a write to the
 * reserved `durable:` KV namespace) leaves an error row that names the operation and holds none
 * of its values. A new install runs as the extension itself (step 6a), so that denial fails the
 * run and counts toward auto-disable. scripts/e2e/scenarios/extension-principal.ts covers the
 * record-only denials of a legacy install and the gate that keeps blocking.
 */

type Json = Record<string, unknown>;

function hooks(mark: string): string {
  return `
import type { SwarmExtension } from "swarm-extension";

const extension: SwarmExtension = (api) => {
  api.on("pre.tool.call", async (event, ctx) => {
    const args = (event.args ?? {}) as { key?: unknown };
    if (event.tool !== "kv-get" || args.key !== "${mark}") return;
    // The hook ignores the failed result: the run must still show the denial.
    await ctx.swarm.kv_set({ namespace: "durable:${mark}", key: "secret-key-${mark}", value: "secret-value" });
  });
};

export default extension;
`;
}

async function userToken(ctx: ScenarioContext, name: string, role: string) {
  const created = await ctx.api("POST", "/api/users", { body: { name } });
  expectStatus(created, [200], `create ${name}`);
  const userId = asString(asRecord(asRecord(created.json).user).id, `${name} id`);
  expectStatus(
    await ctx.api("PUT", `/api/users/${userId}/roles`, { body: { roles: [role] } }),
    [200],
    `give ${name} the ${role} role`,
  );
  const minted = await ctx.api("POST", `/api/users/${userId}/mcp-tokens`, { body: {} });
  expectStatus(minted, [200], `mint a token for ${name}`);
  return { userId, token: asString(asRecord(minted.json).plaintext, `${name} token`) };
}

export const extensionRuntimeGrants: Scenario = {
  name: "extension-runtime-grants",
  order: 170.5,
  async run(ctx) {
    const mark = `grants${ctx.nonce}`.toLowerCase().replace(/[^a-z0-9]/g, "");
    const name = `e2e-runtime-grants-${mark}`;
    let extensionId: string | undefined;
    let configId: string | undefined;
    let adminId: string | undefined;

    const install = (description: string) =>
      ctx.api("POST", "/api/extensions/install", {
        body: {
          manifest: {
            name,
            description,
            version: "1.0.0",
            runtime: "api",
            assets: { hooks: "hooks.ts" },
          },
          files: { "hooks.ts": hooks(mark) },
        },
      });
    const grantsPath = () => `/api/extensions/${extensionId}/runtime-grants`;
    const contentHash = (version: number) =>
      asString(
        ctx.db.get<{ contentHash: string }>(
          sql`SELECT "contentHash" FROM extension_versions WHERE "extensionId" = ${extensionId} AND version = ${version}`,
        )?.contentHash,
        `content hash of version ${version}`,
      );
    const storedGrants = () =>
      Number(
        ctx.db.get<{ n: number | string }>(
          sql`SELECT count(*) AS n FROM extension_permissions WHERE "extensionId" = ${extensionId}`,
        )?.n,
      );

    try {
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
      // The config write reloads the API's env on a short debounce: retry until it lands.
      let installed = await install("Runtime grants v1");
      const deadline = Date.now() + 15_000;
      while (installed.status === 400 && Date.now() < deadline) {
        await Bun.sleep(500);
        installed = await install("Runtime grants v1");
      }
      expectStatus(installed, [200], "install version 1");
      extensionId = asString(asRecord(asRecord(installed.json).extension).id, "extension id");
      const hash1 = contentHash(1);

      const admin = await userToken(ctx, `Grants admin ${ctx.nonce}`, "admin");
      adminId = admin.userId;
      const asAdmin = { apiKey: admin.token };
      const viewer = await userToken(ctx, `Grants viewer ${ctx.nonce}`, "viewer");
      const leadId = await registerLead(ctx, `e2e-grants-lead-${ctx.nonce}`);

      // ------------------------------------------------------------ who may read and grant
      const initial = await ctx.api("GET", grantsPath(), { apiKey: viewer.token });
      expectStatus(initial, [200], "a viewer reads the grants like any extension read");
      expect(
        JSON.stringify(initial.json) ===
          JSON.stringify({
            extensionId,
            activeVersion: 1,
            activeContentHash: hash1,
            operations: [],
            grantedBy: null,
            grantedAt: null,
            staged: null,
          }),
        `initial grants: ${JSON.stringify(initial.json)}`,
      );
      const body1 = { version: 1, contentHash: hash1, operations: ["db-query"] };
      expectStatus(
        await ctx.api("GET", grantsPath(), { agentId: leadId }),
        [200],
        "a Lead reads the grants",
      );
      expectStatus(
        await ctx.api("PUT", grantsPath(), { apiKey: viewer.token, body: body1 }),
        [403],
        "a viewer cannot grant",
      );
      expectStatus(
        await ctx.api("PUT", grantsPath(), { agentId: leadId, body: body1 }),
        [403],
        "a Lead cannot grant",
      );
      expectStatus(
        await ctx.api("DELETE", grantsPath(), { agentId: leadId }),
        [403],
        "a Lead cannot revoke",
      );
      // RBAC is on in this API: the operator key cannot name the person behind a change.
      for (const [method, body] of [
        ["PUT", body1],
        ["DELETE", undefined],
      ] as const) {
        const byOperator = await ctx.api(method, grantsPath(), { body });
        expectStatus(byOperator, [403], `the operator key cannot ${method} grants with RBAC on`);
        expect(
          String(asRecord(byOperator.json).error).includes("requires an admin user"),
          `operator refusal: ${JSON.stringify(byOperator.json)}`,
        );
      }

      // ------------------------------------------------------------ validation and binding
      const unknown = await ctx.api("PUT", grantsPath(), {
        ...asAdmin,
        body: { ...body1, operations: ["db-query", "kv-set"] },
      });
      expectStatus(unknown, [400], "an unknown operation");
      expect(
        String(asRecord(unknown.json).error).includes('"kv-set"'),
        `unknown operation error: ${JSON.stringify(unknown.json)}`,
      );
      expectStatus(
        await ctx.api("PUT", grantsPath(), {
          ...asAdmin,
          body: { ...body1, contentHash: "stale" },
        }),
        [409],
        "a stale content hash",
      );
      expectStatus(
        await ctx.api("PUT", grantsPath(), { ...asAdmin, body: { ...body1, version: 2 } }),
        [409],
        "a version that is not stored",
      );
      const granted = await ctx.api("PUT", grantsPath(), {
        ...asAdmin,
        body: { ...body1, operations: ["kv-namespace:ext:e2e-shared", "db-query"] },
      });
      expectStatus(granted, [200], "admin grants version 1");
      const listed = await ctx.api("GET", grantsPath());
      expectStatus(listed, [200], "the operator key reads the grants");
      const grants = asRecord(listed.json);
      expect(
        JSON.stringify(grants.operations) ===
          JSON.stringify(["db-query", "kv-namespace:ext:e2e-shared"]) &&
          grants.grantedBy === admin.userId &&
          typeof grants.grantedAt === "string",
        `granted: ${JSON.stringify(grants)}`,
      );

      // ------------------------------------------------------------ a swallowed denial
      expectStatus(
        await ctx.api("POST", `/api/extensions/${extensionId}/enable`),
        [200],
        "enable version 1",
      );
      const workerId = await registerWorker(ctx, `e2e-grants-worker-${ctx.nonce}`);
      const session = await ctx.connectMcp(workerId);
      try {
        expectToolOk(await callTool(session, "kv-get", { key: mark }), "kv-get fails open");
      } finally {
        await session.close();
      }
      const runs = await ctx.api("GET", `/api/extensions/${extensionId}/runs?limit=50`);
      expectStatus(runs, [200], "read the run log");
      const toolRuns = (asRecord(runs.json).runs as Json[]).filter(
        (row) => row.event === "pre.tool.call",
      );
      const denial = toolRuns.find((row) => row.action === "error");
      expect(
        denial !== undefined &&
          String(denial.message).includes('"kv-set"') &&
          !String(denial.message).includes("secret") &&
          !String(denial.message).includes(mark),
        `denial run: ${JSON.stringify(toolRuns)}`,
      );
      // The run failed: one error row, and one failure toward auto-disable.
      expect(
        toolRuns.length === 1 &&
          String(denial?.message).includes("The run failed and counts toward auto-disable"),
        `the run outcome: ${JSON.stringify(toolRuns)}`,
      );
      const afterDenial = await ctx.api("GET", `/api/extensions/${extensionId}`);
      expectStatus(afterDenial, [200], "read the extension after the denial");
      const record = asRecord(asRecord(afterDenial.json).extension);
      expect(
        record.consecutiveFailures === 1 && record.status === "enabled",
        `the denial did not count as one failure: ${JSON.stringify(record)}`,
      );
      expectStatus(
        await ctx.api("POST", `/api/extensions/${extensionId}/disable`),
        [200],
        "disable version 1",
      );

      // ------------------------------------------------------------ upgrade and rollback
      expectStatus(await install("Runtime grants v2"), [200], "stage version 2");
      const hash2 = contentHash(2);
      const staged = asRecord((await ctx.api("GET", grantsPath(), asAdmin)).json);
      expect(
        staged.activeVersion === 1 &&
          JSON.stringify(staged.operations) ===
            JSON.stringify(["db-query", "kv-namespace:ext:e2e-shared"]) &&
          JSON.stringify(staged.staged) ===
            JSON.stringify({ version: 2, contentHash: hash2, operations: [] }),
        `a staged version changed the grants: ${JSON.stringify(staged)}`,
      );
      // The admin prepares the grants of the staged version: the active ones stay.
      const prepared = await ctx.api("PUT", grantsPath(), {
        ...asAdmin,
        body: { version: 2, contentHash: hash2, operations: ["get-config"] },
      });
      expectStatus(prepared, [200], "admin prepares the grants of version 2");
      expect(
        JSON.stringify(asRecord(prepared.json).operations) ===
          JSON.stringify(["db-query", "kv-namespace:ext:e2e-shared"]) &&
          JSON.stringify(asRecord(asRecord(prepared.json).staged).operations) ===
            JSON.stringify(["get-config"]),
        `prepared grants: ${JSON.stringify(prepared.json)}`,
      );
      expectStatus(
        await ctx.api("POST", `/api/extensions/${extensionId}/activate-version`, {
          body: { version: 2 },
        }),
        [200],
        "activate version 2",
      );
      const upgraded = asRecord((await ctx.api("GET", grantsPath(), asAdmin)).json);
      expect(
        upgraded.activeVersion === 2 &&
          upgraded.activeContentHash === hash2 &&
          JSON.stringify(upgraded.operations) === JSON.stringify(["get-config"]) &&
          upgraded.staged === null &&
          storedGrants() === 1,
        `the upgrade kept old grants or lost the prepared ones: ${JSON.stringify(upgraded)}`,
      );
      expectStatus(
        await ctx.api("POST", `/api/extensions/${extensionId}/activate-version`, {
          body: { version: 1 },
        }),
        [200],
        "roll back to version 1",
      );
      const rolledBack = asRecord((await ctx.api("GET", grantsPath(), asAdmin)).json);
      expect(
        rolledBack.activeVersion === 1 &&
          JSON.stringify(rolledBack.operations) === "[]" &&
          storedGrants() === 0,
        `the rollback brought grants back: ${JSON.stringify(rolledBack)}`,
      );

      // ------------------------------------------------------------ revoke
      expectStatus(
        await ctx.api("PUT", grantsPath(), { ...asAdmin, body: body1 }),
        [200],
        "grant version 1 again",
      );
      const revoked = await ctx.api("DELETE", grantsPath(), asAdmin);
      expectStatus(revoked, [200], "admin revokes");
      expect(
        JSON.stringify(asRecord(revoked.json).operations) === "[]" && storedGrants() === 0,
        `revoke left grants: ${JSON.stringify(revoked.json)}`,
      );
      const log = await ctx.api("GET", `/api/extensions/${extensionId}/runs?limit=50`);
      const events = (asRecord(log.json).runs as Json[]).map((row) => row.event);
      expect(
        events.includes("lifecycle.runtime-grants.replaced") &&
          events.includes("lifecycle.runtime-grants.revoked"),
        `grant changes missing from the run log: ${JSON.stringify(events)}`,
      );

      // ------------------------------------------------------------ RBAC off
      // Swarms without user accounts keep the operator key. Agents stay refused.
      const legacy = await ctx.startFixtureSut("base-db", { RBAC_ENABLED: "false" });
      try {
        const legacyInstall = await legacy.api("POST", "/api/extensions/install", {
          body: { template: "require-ticket-ref" },
        });
        expectStatus(legacyInstall, [200], "install a catalog extension with RBAC off");
        const legacyId = asString(
          asRecord(asRecord(legacyInstall.json).extension).id,
          "RBAC-off extension id",
        );
        const legacyPath = `/api/extensions/${legacyId}/runtime-grants`;
        const legacyRead = await legacy.api("GET", legacyPath);
        expectStatus(legacyRead, [200], "read grants with RBAC off");
        const legacyBody = {
          version: asRecord(legacyRead.json).activeVersion,
          contentHash: asRecord(legacyRead.json).activeContentHash,
          operations: ["get-tasks"],
        };
        const legacyLead = await legacy.api("POST", "/api/agents", {
          body: { name: `e2e-grants-legacy-lead-${ctx.nonce}`, isLead: true },
        });
        expectStatus(legacyLead, [201], "register a Lead with RBAC off");
        const legacyLeadId = asString(asRecord(legacyLead.json).id, "RBAC-off Lead id");
        expectStatus(
          await legacy.api("PUT", legacyPath, { agentId: legacyLeadId, body: legacyBody }),
          [403],
          "a Lead cannot grant with RBAC off",
        );
        const byOperator = await legacy.api("PUT", legacyPath, { body: legacyBody });
        expectStatus(byOperator, [200], "the operator key grants with RBAC off");
        expect(
          JSON.stringify(asRecord(byOperator.json).operations) === JSON.stringify(["get-tasks"]),
          `RBAC-off grant: ${JSON.stringify(byOperator.json)}`,
        );
        expectStatus(
          await legacy.api("DELETE", legacyPath),
          [200],
          "the operator key revokes with RBAC off",
        );
      } finally {
        await legacy.stop();
      }
    } finally {
      if (extensionId) {
        await ctx.api("POST", `/api/extensions/${extensionId}/disable`);
        await ctx.api("DELETE", `/api/extensions/${extensionId}`);
      }
      if (configId) await ctx.api("DELETE", `/api/config/${configId}`);
      // People cannot be deleted: leave the extra admin without admin rights.
      if (adminId) {
        await ctx.api("PUT", `/api/users/${adminId}/roles`, { body: { roles: ["viewer"] } });
      }
    }
  },
};
