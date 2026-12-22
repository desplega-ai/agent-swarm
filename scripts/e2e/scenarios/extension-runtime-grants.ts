import { sql } from "../db";
import { asRecord, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { callTool, expectToolError, expectToolOk } from "./knowledge-helpers";
import { registerLead } from "./slack-helpers";
import { registerWorker } from "./workflow-helpers";

/**
 * Administrator runtime grants of an extension, through the running API.
 *
 * Anyone who reads extensions reads grants. With RBAC on, only an admin user changes them: a
 * viewer, a Lead and the operator key get 403, unless the operator key names an admin that was
 * picked in the dashboard. With RBAC off (a second API), the operator key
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
 *
 * Install is consent: an admin user who installs an upgrade of an enabled extension grants the
 * operations its code calls, and the upgrade activates. An admin who activates a version that
 * the operator key staged grants its operations too. Each automatic grant writes rows that name
 * the admin and a `lifecycle.runtime-grants.consented` run, and the hook's granted calls pass
 * with no PUT.
 *
 * An upgrade keeps grants: a Lead installs a version that uses the same operations, and it is
 * active at once with the admin's grants. After the admin removes one, the Lead's next version
 * stays staged, and the response and the 409 name only the removed operation.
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

/** A gate on `kv-get` of key `<mark>-consent` that reports what its `ctx.swarm` calls got. */
function consentHooks(mark: string, label: string, calls: "none" | "db" | "db+tasks"): string {
  const db = `const db = (await ctx.swarm.db_query({ sql: "SELECT 1 AS one" })) as Answer;`;
  const ok = (name: string) => `\${${name}?.success === true ? "ok" : "denied"}`;
  const probes = {
    none: `const report = "no calls";`,
    db: `${db}
    const report = \`db-query ${ok("db")}\`;`,
    "db+tasks": `${db}
    const tasks = (await ctx.swarm.task_list({ limit: 1 })) as Answer;
    const report = \`db-query ${ok("db")}, get-tasks ${ok("tasks")}\`;`,
  }[calls];
  return `
import { block, type SwarmExtension } from "swarm-extension";

type Answer = { success?: boolean };

const extension: SwarmExtension = (api) => {
  api.on("pre.tool.call", async (event, ctx) => {
    const args = (event.args ?? {}) as { key?: unknown };
    if (event.tool !== "kv-get" || args.key !== "${mark}-consent") return;
    ${probes}
    return block(\`${label}: \${report}\`);
  });
};

export default extension;
`;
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
    let consentId: string | undefined;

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
      // RBAC is on in this API: the operator key alone names no person. A dashboard on that key
      // names its picked user, who counts only as an active admin, and never for an agent.
      const picked = (userId: string, agentId?: string) =>
        ctx.api("PUT", grantsPath(), {
          agentId,
          body: body1,
          headers: { "X-Swarm-User-Id": userId },
        });
      for (const [label, refused] of [
        ["a picked viewer", await picked(viewer.userId)],
        ["a picked user that does not exist", await picked("missing")],
        ["a Lead that names an admin", await picked(admin.userId, leadId)],
      ] as const) {
        expectStatus(refused, [403], label);
      }
      const byPickedAdmin = await picked(admin.userId);
      expectStatus(byPickedAdmin, [200], "the operator key as a picked admin");
      expect(
        asRecord(byPickedAdmin.json).grantedBy === admin.userId,
        `the grant must name the picked admin: ${byPickedAdmin.text}`,
      );
      expect(
        await pollUntil(
          () =>
            ctx.db.get(
              sql`SELECT id FROM permission_audit WHERE "principalId" = ${admin.userId} AND verb = 'extension.grant' AND decision = 'allow' AND reason = 'operator key, acting as this user'`,
            ) != null,
          10_000,
        ),
        "the audit must say that the operator key acted as the admin",
      );
      expectStatus(await ctx.api("DELETE", grantsPath(), asAdmin), [200], "undo that grant");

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
      // The hook writes to a namespace that no grant covers, and the operator key does not consent:
      // only `force` activates it. It keeps the prepared grants.
      expectStatus(
        await ctx.api("POST", `/api/extensions/${extensionId}/activate-version`, {
          body: { version: 2, force: true },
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
          body: { version: 1, force: true },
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
      // A reinstall of version 1's content matches the active version 1, not the newest version 2,
      // and the response reports the version that holds that content.
      const reinstalled = await install("Runtime grants v1");
      expectStatus(reinstalled, [200], "reinstall version 1's content after the rollback");
      const again = asRecord(reinstalled.json);
      const againOps = asRecord(again.runtimeOperations);
      expect(
        again.contentDeduped === true &&
          asRecord(again.extension).activeVersion === 1 &&
          againOps.version === 1 &&
          againOps.contentHash === hash1,
        `the reinstall reported another version: ${JSON.stringify(again)}`,
      );

      // ------------------------------------------------------------ add and remove without a replace
      const change = (body: Json, auth: { apiKey?: string } = asAdmin) =>
        ctx.api("PATCH", grantsPath(), { ...auth, body });
      const v1 = { version: 1, contentHash: hash1 };
      expectStatus(
        await change({ ...v1, add: ["db-query"] }, {}),
        [403],
        "the operator key cannot PATCH grants with RBAC on",
      );
      expectStatus(
        await change({ ...v1, add: ["db-query"] }, { apiKey: viewer.token }),
        [403],
        "a viewer cannot PATCH grants",
      );
      const added = await change({ ...v1, add: ["db-query", "get-tasks"] });
      expectStatus(added, [200], "admin adds two grants to version 1");
      // Another admin's grant since a read stays: the change names only what it changes.
      const changed = await change({ ...v1, add: ["slack-post"], remove: ["db-query"] });
      expectStatus(changed, [200], "admin adds one grant and removes another");
      expect(
        JSON.stringify(asRecord(changed.json).operations) ===
          JSON.stringify(["get-tasks", "slack-post"]) && storedGrants() === 2,
        `the change touched more than it named: ${JSON.stringify(changed.json)}`,
      );
      // A retry changes no row, so it logs nothing.
      expectStatus(
        await change({ ...v1, add: ["slack-post"], remove: ["db-query"] }),
        [200],
        "the same change again",
      );
      const changeLog = (
        asRecord((await ctx.api("GET", `/api/extensions/${extensionId}/runs?limit=50`)).json)
          .runs as Json[]
      ).filter((row) => row.event === "lifecycle.runtime-grants.changed");
      expect(
        changeLog.length === 2 &&
          changeLog.some(
            (row) =>
              String(row.message) ===
              "Runtime grants added: slack-post. Removed: db-query. Now: get-tasks, slack-post.",
          ),
        `the run log names more than the changed rows: ${JSON.stringify(changeLog)}`,
      );
      for (const [body, status, label] of [
        [{ ...v1 }, 400, "a change that names no operation"],
        [{ ...v1, add: ["get-tasks"], remove: ["get-tasks"] }, 400, "one operation in both lists"],
        [{ ...v1, add: ["kv-set"] }, 400, "an unknown operation"],
        [{ ...v1, contentHash: "stale", add: ["db-query"] }, 409, "a stale content hash"],
        [{ ...v1, version: 9, add: ["db-query"] }, 409, "a version that is not stored"],
        [
          {
            ...v1,
            add: Array.from({ length: 63 }, (_, i) => `kv-namespace:ext:e2e-limit-${i}`),
          },
          400,
          "a change past the grant limit",
        ],
      ] as const) {
        expectStatus(await change(body), [status], label);
      }
      // The refused change past the limit wrote nothing.
      expect(storedGrants() === 2, `a refused change wrote grants: ${storedGrants()}`);
      expectStatus(
        await ctx.api("PUT", grantsPath(), { ...asAdmin, body: body1 }),
        [200],
        "grant version 1 again",
      );

      // ------------------------------------------------------------ revoke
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
          events.includes("lifecycle.runtime-grants.changed") &&
          events.includes("lifecycle.runtime-grants.revoked"),
        `grant changes missing from the run log: ${JSON.stringify(events)}`,
      );

      // ------------------------------------------------------------ install is consent
      const consentName = `e2e-install-consent-${mark}`;
      const consentBundle = (version: string, calls: "none" | "db" | "db+tasks") => ({
        manifest: {
          name: consentName,
          description: `Install consent ${version}`,
          version,
          runtime: "api",
          assets: { hooks: "hooks.ts" },
        },
        files: { "hooks.ts": consentHooks(mark, `consent ${version}`, calls) },
      });
      const consentV1 = await ctx.api("POST", "/api/extensions/install", {
        body: consentBundle("1.0.0", "none"),
      });
      expectStatus(consentV1, [200], "the operator key installs consent version 1");
      consentId = asString(asRecord(asRecord(consentV1.json).extension).id, "consent id");
      expectStatus(
        await ctx.api("POST", `/api/extensions/${consentId}/enable`),
        [200],
        "enable consent version 1",
      );
      const consentProbe = async (label: string, expected: string) => {
        const probeWorker = await registerWorker(ctx, `e2e-consent-${label}-${ctx.nonce}`);
        const probeSession = await ctx.connectMcp(probeWorker);
        try {
          expectToolError(
            await callTool(probeSession, "kv-get", { key: `${mark}-consent` }),
            label,
            expected,
          );
        } finally {
          await probeSession.close();
        }
      };
      const consentRows = (version: number) =>
        ctx.db.query<{ operation: string; created_by: string | null }>(
          sql`SELECT operation, created_by FROM extension_permissions WHERE "extensionId" = ${consentId} AND version = ${version} ORDER BY operation`,
        );

      // An admin upgrades the enabled extension: the upgrade is granted and active at once.
      const upgradedByAdmin = await ctx.api("POST", "/api/extensions/install", {
        ...asAdmin,
        body: consentBundle("2.0.0", "db"),
      });
      expectStatus(upgradedByAdmin, [200], "an admin upgrades to version 2");
      const upgradedBody = asRecord(upgradedByAdmin.json);
      const upgradedRecord = asRecord(upgradedBody.extension);
      expect(
        JSON.stringify(upgradedBody.autoGranted) === JSON.stringify(["db-query"]) &&
          upgradedRecord.version === 2 &&
          upgradedRecord.activeVersion === 2 &&
          upgradedRecord.enabled === true,
        `the admin upgrade was not granted and active: ${JSON.stringify(upgradedBody)}`,
      );
      expect(
        JSON.stringify(consentRows(2)) ===
          JSON.stringify([{ operation: "db-query", created_by: admin.userId }]),
        `version 2 grant rows: ${JSON.stringify(consentRows(2))}`,
      );
      await consentProbe("admin-upgrade", "consent 2.0.0: db-query ok");

      // The operator key cannot grant with RBAC on: its upgrade stays staged without grants.
      const stagedByOperator = await ctx.api("POST", "/api/extensions/install", {
        body: consentBundle("3.0.0", "db+tasks"),
      });
      expectStatus(stagedByOperator, [200], "the operator key stages version 3");
      const stagedBody = asRecord(stagedByOperator.json);
      expect(
        JSON.stringify(stagedBody.autoGranted) === "[]" &&
          asRecord(stagedBody.extension).activeVersion === 2 &&
          JSON.stringify(asRecord(stagedBody.runtimeOperations).ungranted) ===
            JSON.stringify(["db-query", "get-tasks"]),
        `version 3 was not staged without grants: ${JSON.stringify(stagedBody)}`,
      );
      // An admin activates it: the activation grants what its code calls.
      const activatedByAdmin = await ctx.api(
        "POST",
        `/api/extensions/${consentId}/activate-version`,
        { ...asAdmin, body: { version: 3 } },
      );
      expectStatus(activatedByAdmin, [200], "an admin activates version 3");
      const activatedBody = asRecord(activatedByAdmin.json);
      expect(
        JSON.stringify(activatedBody.autoGranted) === JSON.stringify(["db-query", "get-tasks"]) &&
          asRecord(activatedBody.extension).activeVersion === 3,
        `the admin activation was not granted: ${JSON.stringify(activatedBody)}`,
      );
      expect(
        JSON.stringify(consentRows(3)) ===
          JSON.stringify([
            { operation: "db-query", created_by: admin.userId },
            { operation: "get-tasks", created_by: admin.userId },
          ]),
        `version 3 grant rows: ${JSON.stringify(consentRows(3))}`,
      );
      await consentProbe("admin-activation", "consent 3.0.0: db-query ok, get-tasks ok");
      const consentLog = await ctx.api("GET", `/api/extensions/${consentId}/runs?limit=50`);
      const consented = (asRecord(consentLog.json).runs as Json[]).filter(
        (row) => row.event === "lifecycle.runtime-grants.consented",
      );
      expect(
        consented.map((row) => row.version).join(",") === "3,2",
        `consent run log: ${JSON.stringify(consented)}`,
      );

      // ------------------------------------------------------------ an upgrade keeps grants
      const leadInstall = async (version: string) => {
        const response = await ctx.api("POST", "/api/extensions/install", {
          agentId: leadId,
          body: consentBundle(version, "db+tasks"),
        });
        expectStatus(response, [200], `a Lead installs ${version}`);
        return asRecord(response.json);
      };
      const kept = await leadInstall("4.0.0");
      expect(
        JSON.stringify(kept.autoGranted) === "[]" &&
          JSON.stringify(kept.carriedGrants) === JSON.stringify(["db-query", "get-tasks"]) &&
          asRecord(kept.extension).activeVersion === 4,
        `the Lead's upgrade did not keep its grants: ${JSON.stringify(kept)}`,
      );
      expect(
        JSON.stringify(consentRows(4)) ===
          JSON.stringify([
            { operation: "db-query", created_by: admin.userId },
            { operation: "get-tasks", created_by: admin.userId },
          ]),
        `version 4 grant rows: ${JSON.stringify(consentRows(4))}`,
      );
      await consentProbe("lead-upgrade", "consent 4.0.0: db-query ok, get-tasks ok");
      const carriedLog = await ctx.api("GET", `/api/extensions/${consentId}/runs?limit=50`);
      const carried = (asRecord(carriedLog.json).runs as Json[]).find(
        (row) => row.event === "lifecycle.runtime-grants.carried",
      );
      expect(
        carried?.version === 4 &&
          carried.agentId === leadId &&
          String(carried.message).includes(`get-tasks (granted to version 3 by ${admin.userId})`),
        `carried run log: ${JSON.stringify(carried)}`,
      );

      // The admin removes one grant: the Lead's next version waits for exactly that one.
      expectStatus(
        await ctx.api("PATCH", `/api/extensions/${consentId}/runtime-grants`, {
          ...asAdmin,
          body: {
            version: 4,
            contentHash: asRecord(kept.runtimeOperations).contentHash,
            add: [],
            remove: ["get-tasks"],
          },
        }),
        [200],
        "the admin removes get-tasks",
      );
      const waiting = await leadInstall("5.0.0");
      expect(
        JSON.stringify(waiting.waitingOperations) === JSON.stringify(["get-tasks"]) &&
          asRecord(waiting.extension).activeVersion === 4 &&
          consentRows(5).length === 0,
        `the removed grant did not hold the upgrade: ${JSON.stringify(waiting)}`,
      );
      const refusedLead = await ctx.api("POST", `/api/extensions/${consentId}/activate-version`, {
        agentId: leadId,
        body: { version: 5 },
      });
      expectStatus(refusedLead, [409], "a Lead cannot bring the removed grant back");
      expect(
        JSON.stringify(asRecord(refusedLead.json).operations) === JSON.stringify(["get-tasks"]),
        `409 operations: ${JSON.stringify(refusedLead.json)}`,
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
      if (consentId) {
        await ctx.api("POST", `/api/extensions/${consentId}/disable`);
        await ctx.api("DELETE", `/api/extensions/${consentId}`);
      }
      if (configId) await ctx.api("DELETE", `/api/config/${configId}`);
      // People cannot be deleted: leave the extra admin without admin rights.
      if (adminId) {
        await ctx.api("PUT", `/api/users/${adminId}/roles`, { body: { roles: ["viewer"] } });
      }
    }
  },
};
