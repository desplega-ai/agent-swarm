import { editDbFixture, loadDbFixture } from "../db";
import {
  type ApiClient,
  asRecord,
  asRecords,
  asString,
  expect,
  expectStatus,
  pollUntil,
} from "../http";
import type { Scenario } from "../run";

const readMethods = new Set(["GET", "HEAD"]);
const httpMethods = new Set([...readMethods, "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "TRACE"]);

const zeroRole = "sweep-zero";
const skippedOperations = new Set([
  // Process changes, background jobs and external calls.
  "GET /api/fs/me",
  "GET /api/fs/tasks/{taskId}/files/{attachmentId}/raw",
  "GET /api/fs/tasks/{taskId}/files/{attachmentId}/signed-url",
  "GET /api/integrations-catalog",
  "GET /api/integrations-catalog/{domain}/surface",
  "GET /api/link-preview",
  "GET /api/mcp-oauth/{mcpServerId}/authorize",
  "GET /api/mcp-oauth/{mcpServerId}/authorize-url",
  "GET /api/mcp-oauth/{mcpServerId}/metadata",
  "GET /api/objects/{id}",
  "GET /api/poll",
  "GET /api/trackers/jira/authorize",
  "GET /api/trackers/linear/authorize",
  "POST /api/active-sessions/cleanup",
  "POST /api/active-sessions/recover-orphaned-tasks",
  "POST /api/apps/{id}/actions/{name}",
  "POST /api/apps/{id}/sync",
  "POST /api/antigravity-oauth/auth",
  "POST /api/codex-oauth/device",
  "POST /api/codex-oauth/device/{flowId}/poll",
  "POST /api/config/reload",
  "POST /api/extensions/install",
  "POST /api/fs/agent-credentials",
  "POST /api/fs/continue",
  "POST /api/fs/keys",
  "POST /api/fs/members/invite",
  "POST /api/github/installation-token",
  "POST /api/grok-build/auth",
  "POST /api/heartbeat/checklist",
  "POST /api/heartbeat/sweep",
  "POST /api/integrations/chat/telegram/register-webhook",
  "POST /api/integrations/claude-managed/test",
  "POST /api/invites",
  "POST /api/mcp-oauth/{mcpServerId}/manual-client",
  "POST /api/mcp-oauth/{mcpServerId}/refresh",
  "POST /api/memory/re-embed",
  "POST /api/models-catalog/refresh",
  "POST /api/oauth-apps/discover",
  "POST /api/oauth-apps/{id}/authorize-url",
  "POST /api/oauth-apps/{provider}/refresh",
  "POST /api/oauth-authorizations/{id}/refresh",
  "POST /api/oauth/keep-warm/codex",
  "POST /api/ranking/opt-in",
  "POST /api/ranking/opt-out",
  "POST /api/savings/calibration",
  "POST /api/schedules/{id}/run",
  "POST /api/script-connections/{id}/mcp-call",
  "POST /api/script-connections/{id}/refresh",
  "POST /api/script-connections/{id}/sql-query",
  "POST /api/skills/install-remote",
  "POST /api/skills/sync-filesystem",
  "POST /api/skills/sync-remote",
  "POST /api/telemetry/enable",
  "POST /api/trackers/jira/refresh",
  "POST /api/trackers/jira/webhook-register",
  "POST /api/trackers/linear/refresh",
  "POST /api/users/{id}/merge",
  "POST /status/test-connection",
  "DELETE /api/mcp-oauth/{mcpServerId}",
  "DELETE /api/oauth-apps/{provider}/tokens",
  "DELETE /api/oauth-authorizations/{id}",
  "DELETE /api/trackers/jira/disconnect",
  "DELETE /api/trackers/jira/webhook/{id}",
  "DELETE /api/trackers/linear/disconnect",
  // These integration status routes require providers disabled in this fixture.
  "GET /api/trackers/jira/status",
  "GET /api/trackers/linear/status",
  // Streaming and internal callbacks need a different client or credential.
  "GET /api/controllers/connect",
  "GET /api/prompt-templates/events",
  "GET /api/internal/script-runs/{runId}/steps/{stepKey}",
  "POST /api/internal/raw-llm",
  "POST /api/internal/script-runs/{runId}/agent-task",
  "POST /api/internal/script-runs/{runId}/heartbeat",
  "POST /api/internal/script-runs/{runId}/status",
  "POST /api/internal/script-runs/{runId}/steps",
  "POST /api/sessions/tokens",
  "DELETE /api/sessions/tokens/{tokenId}",
  "POST /close",
  "POST /ping",
]);

type Principal = Awaited<ReturnType<typeof createPrincipal>>;

async function createPrincipal(api: ApiClient, label: string, roles: string[]) {
  const created = await api("POST", "/api/users", { body: { name: label, status: "active" } });
  expectStatus(created, [200], `create ${label} for the sweep`);
  const id = asString(asRecord(asRecord(created.json).user).id, "user id");
  expectStatus(
    await api("PUT", `/api/users/${id}/roles`, { body: { roles } }),
    [200],
    `assign ${roles.join(", ")}`,
  );
  const minted = await api("POST", `/api/users/${id}/mcp-tokens`, { body: {} });
  expect(minted.status === 200, `mint ${label} user token: ${minted.status}`);
  const apiKey = asString(asRecord(minted.json).plaintext, "user token");
  const who = await api("GET", "/api/whoami", { apiKey });
  expectStatus(who, [200], `authenticate ${label}`);
  const principal = asRecord(who.json);
  const grant = asRecord(principal.grants);
  expect(
    principal.kind === "user" &&
      asRecord(principal.user).id === id &&
      Bun.deepEquals(grant.roles, [...roles].sort()) &&
      grant.grantsAll === roles.includes("admin") &&
      Array.isArray(grant.verbs),
    `whoami grants for ${label}: ${JSON.stringify(grant)}`,
  );
  return {
    id,
    label,
    apiKey,
    grantsAll: grant.grantsAll === true,
    verbs: new Set(grant.verbs),
  };
}

export const rbacRouteSweep: Scenario = {
  name: "rbac-route-sweep",
  order: 616,
  async run(ctx) {
    const { fixture } = editDbFixture(
      await loadDbFixture("base-db"),
      "sweep-zero-role",
      (db) => {
        db.run('INSERT INTO roles (id, name, "isBuiltin", "grantsAll") VALUES (?, ?, 0, 0)', [
          zeroRole,
          zeroRole,
        ]);
      },
      { migrate: true },
    );
    const { api, db, stop } = await ctx.startFixtureSut(fixture, {
      RBAC_ENABLED: "true",
      RBAC_DEFAULT_ROLE: "viewer",
      RBAC_AUDIT_DISABLED: "false",
    });
    try {
      const spec = await api("GET", "/openapi.json", { apiKey: null });
      expectStatus(spec, [200], "read served OpenAPI");
      const catalog = await api("GET", "/api/rbac/roles");
      expectStatus(catalog, [200], "read role catalog");
      const principals: Principal[] = [];
      for (const role of ["admin", "requester", "viewer", "auditor"]) {
        const roles = role === "auditor" ? ["viewer", "auditor"] : [role];
        principals.push(await createPrincipal(api, role, roles));
      }
      const areas = asRecords(catalog.json, "areas")
        .filter(({ levels }) => Array.isArray(levels) && levels.includes("manage"))
        .map(({ id }) => asString(id, "permission area"));
      expect(areas.length > 0, "the API exposes permission areas with Manage");
      for (const area of [...areas, "baseline"]) {
        const name = `sweep-${area}`;
        const created = await api("POST", "/api/rbac/roles", {
          body: { name, areas: area === "baseline" ? {} : { [area]: "manage" } },
        });
        expectStatus(created, [201], `create role ${name}`);
        const principal = await createPrincipal(api, name, [name]);
        if (area === "baseline") {
          expect(
            Bun.deepEquals([...principal.verbs].sort(), [
              "checklist.write.own",
              "favorite.write.own",
            ]),
            "an empty areas map grants only the two baseline verbs",
          );
        }
        principals.push(principal);
      }
      const zero = await createPrincipal(api, zeroRole, [zeroRole]);
      expect(zero.verbs.size === 0, "whoami returns verbs: [] for the zero-permission role");
      principals.push(zero);

      const pathId = crypto.randomUUID();
      const mismatches: string[] = [];
      const skipped: string[] = [];
      const expectedAudits = new Map<string, string[]>();
      let calls = 0;
      const paths = asRecord(asRecord(spec.json).paths);
      for (const [path, methods] of Object.entries(paths)) {
        for (const [key, definition] of Object.entries(asRecord(methods))) {
          const method = key.toUpperCase();
          if (!httpMethods.has(method)) continue;
          const operation = asRecord(definition);
          const read = readMethods.has(method);
          const posture = operation["x-rbac"];
          const rbac = posture === undefined ? {} : asRecord(posture);
          const permission = typeof rbac.permission === "string" ? rbac.permission : undefined;
          const label = `${method} ${path}`;
          if (!read && !permission && rbac.ungated !== true) {
            mismatches.push(`${label}: expected a declared write posture, got none`);
          }
          if (skippedOperations.has(label)) {
            skipped.push(label);
            continue;
          }
          if (!Array.isArray(operation.security) || operation.security.length === 0) continue;

          const requestPath = path.replace(/\{[^}]+\}/g, pathId);
          const admittedVerbs = Array.isArray(rbac.alsoAdmits)
            ? [permission, ...rbac.alsoAdmits]
            : [permission];
          const admits = ({ grantsAll, verbs }: Principal) =>
            grantsAll || (permission ? admittedVerbs.some((verb) => verbs.has(verb)) : read);
          const reason = permission
            ? `admission: missing permission '${permission}'`
            : "admission: route has no permission verb (operator-only)";
          // Admission matches the parameter route first. Both DELETEs declare config.delete.any.
          const auditRoute =
            label === "DELETE /api/config/pool-keys" ? "DELETE /api/config/{id}" : label;
          // One request per role at a time for this operation. Finish the batch
          // before advancing so the fixture handles at most one batch of writes.
          await Promise.all(
            principals.map(async (principal) => {
              const { id, label: role, apiKey } = principal;
              const expected = admits(principal);
              ++calls;
              try {
                const res = await api(method, requestPath, {
                  apiKey,
                  body: read || method === "DELETE" ? undefined : {},
                  redirect: "manual",
                  timeoutMs: 5_000,
                  record: false,
                });
                const envelope = res.json as { error?: string; message?: string } | null;
                const error = envelope?.error ?? envelope?.message ?? res.text;
                const refused = res.status === 403 && error === `Forbidden: ${reason}`;
                const inconclusive = res.status === 401 || res.status === 408 || res.status >= 500;
                if (inconclusive || (!expected && !refused) || (principal.grantsAll && refused)) {
                  mismatches.push(
                    `${label} as ${role}: expected ${expected ? "admit" : reason}, got ${res.status} ${String(error).slice(0, 200)}`,
                  );
                } else if (
                  !principal.grantsAll &&
                  (!expected ||
                    (res.status === 403 && String(error).startsWith("Forbidden: admission")))
                ) {
                  const key = JSON.stringify([id, auditRoute, expected ? null : reason]);
                  const probes = expectedAudits.get(key) ?? [];
                  probes.push(
                    `${label} as ${role}: expected an admission ${expected ? "allow" : "denial"} audit`,
                  );
                  expectedAudits.set(key, probes);
                }
              } catch (error) {
                mismatches.push(
                  `${label} as ${role}: expected ${expected ? "admit" : reason}, got ${String(error)}`,
                );
              }
            }),
          );
        }
      }
      // Only route admission writes these audit rows. A handler can return
      // the same status and text after admission allows the request.
      let missingAudits: string[] = [];
      await pollUntil(() => {
        const counts = new Map<string, number>();
        for (const { principalId, resourceId, reason, total } of db.query<{
          principalId: string;
          resourceId: string;
          reason: string | null;
          total: number | string;
        }>(`SELECT "principalId", "resourceId", reason, COUNT(*) AS total FROM permission_audit
            WHERE source = 'http' AND "resourceType" = 'http-route'
            GROUP BY "principalId", "resourceId", reason`)) {
          counts.set(JSON.stringify([principalId, resourceId, reason]), Number(total));
        }
        missingAudits = [...expectedAudits].flatMap(([key, probes]) =>
          probes.slice(counts.get(key) ?? 0),
        );
        return missingAudits.length === 0;
      }, 5_000);
      mismatches.push(...missingAudits);
      expect(calls > 0, "the sweep exercised authenticated operations");
      ctx.log(`calls: ${calls}`);
      ctx.log(`skipped: ${skipped.length}`);
      for (const operation of skipped.sort()) ctx.log(`skip ${operation}`);
      ctx.log(`mismatches: ${mismatches.length}`);
      expect(mismatches.length === 0, mismatches.sort().join("\n"));
    } finally {
      await stop();
    }
  },
};
