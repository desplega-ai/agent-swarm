import { type Engine, editDbFixture, loadDbFixture, sql } from "../db";
import { type ApiClient, asRecord, asRecords, asString, expect, expectStatus } from "../http";
import type { FixtureSut, Scenario, ScenarioContext } from "../run";
import { claimTask, createAssignedTask } from "./core-helpers";
import { registerLead, registerWorker } from "./slack-helpers";

async function installCoder({ api, db }: FixtureSut) {
  const response = await api("POST", "/api/extensions/install", {
    body: { template: "worker-profiles" },
  });
  expectStatus(response, [200], "install the Coder profile");
  const id = asString(asRecord(asRecord(response.json).extension).id, "installation ID");
  expectStatus(await api("POST", `/api/extensions/${id}/enable`), [200], "enable Coder");
  const profile = db.get<{ id: string; revision: number }>(
    sql`SELECT p.id, p.revision FROM agent_profiles p JOIN extension_assets a
        ON a."assetId" = p.id WHERE a."extensionId" = ${id} AND a.kind = 'agent-profile'`,
  );
  expect(profile, "the installation has no profile");
  return profile;
}

/** A local profile can have the same content as a package profile and a different owner. */
export async function withIndependentProfile(
  ctx: ScenarioContext,
  check: (api: ApiClient, id: string) => Promise<void>,
) {
  const fixture = await ctx.startFixtureSut("base-db", ctx.llm.env);
  try {
    const source = await installCoder(fixture);
    const id = crypto.randomUUID();
    await fixture.restart({
      offline: [
        sql`INSERT INTO agent_profiles (id, name, description, payload, revision, "createdAt", "updatedAt")
            SELECT ${id}, 'independent-coder', description, payload, revision, "createdAt", "updatedAt"
            FROM agent_profiles WHERE id = ${source.id}`,
      ],
    });
    const list = await fixture.api("GET", "/api/agent-profiles");
    expectStatus(list, [200], "read edit access for profiles");
    const profiles = asRecords(list.json, "profiles");
    for (const [profileId, canEdit] of [
      [id, true],
      [source.id, false],
    ] as const) {
      const detail = await fixture.api("GET", `/api/agent-profiles/${profileId}`);
      expectStatus(detail, [200], "preview profile permissions");
      expect(
        profiles.find((row) => row.id === profileId)?.canEdit === canEdit &&
          asRecord(detail.json).canEdit === canEdit,
        "only independent profiles permit operator edits",
      );
    }
    await check(fixture.api, id);
  } finally {
    await fixture.stop();
  }
}

/** Exercise independent profile writes through the same boundaries as managed profiles. */
export const agentProfileControls: Scenario = {
  name: "agent-profile-controls",
  order: 174.9,
  async run(ctx) {
    const role = "profile-editor";
    const { fixture: database } = editDbFixture(
      await loadDbFixture("base-db"),
      "1a-5-profile-controls",
      (db) => {
        db.run('INSERT INTO roles (id, name, "isBuiltin", "grantsAll") VALUES (?, ?, 0, 0)', [
          role,
          role,
        ]);
        db.run('INSERT INTO role_permissions ("roleId", verb) VALUES (?, ?)', [
          role,
          "agent_profile.write",
        ]);
      },
      { migrate: true },
    );
    const fixture = await ctx.startFixtureSut(database, {
      ...ctx.llm.env,
      RBAC_ENABLED: "true",
      RBAC_DEFAULT_ROLE: "admin",
      RUNTIME_POOLS_ENABLED: "true",
    });
    const { api, db } = fixture;
    try {
      const source = await installCoder(fixture);
      const id = crypto.randomUUID();
      const peer = crypto.randomUUID();
      await fixture.restart({
        offline: [id, peer].map(
          (profileId) => sql`INSERT INTO agent_profiles
            (id, name, description, payload, revision, "createdAt", "updatedAt")
            SELECT ${profileId}, ${`local-${profileId}`}, description, payload, 1, "createdAt", "updatedAt"
            FROM agent_profiles WHERE id = ${source.id}`,
        ),
      });
      const path = `/api/agent-profiles/${id}`;
      const read = async () => {
        const response = await api("GET", path);
        expectStatus(response, [200], "read the independent profile");
        return asRecord(response.json);
      };
      const stored = () =>
        JSON.stringify(db.get(sql`SELECT * FROM agent_profiles WHERE id = ${id}`));
      const before = await read();
      expect(before.managedBy === null && before.canEdit === true, "the copy is not independent");
      const originalStored = stored();
      expectStatus(
        await api("PATCH", path, {
          body: { revision: 1, files: { soulMd: asRecord(before.files).soulMd } },
        }),
        [200],
        "accept an unchanged profile with the original stored key order",
      );
      expect(stored() === originalStored, "JSON key order changed an unchanged profile revision");
      // The write permission does not require the read permission or setup approval.
      const makeUser = async (label: string, roles: string[]) => {
        const created = await api("POST", "/api/users", { body: { name: label } });
        expectStatus(created, [200], "create a profile user");
        const userId = asString(asRecord(asRecord(created.json).user).id, "profile user ID");
        expectStatus(
          await api("PUT", `/api/users/${userId}/roles`, { body: { roles } }),
          [200],
          "assign profile permissions",
        );
        const minted = await api("POST", `/api/users/${userId}/mcp-tokens`, { body: {} });
        expectStatus(minted, [200], "mint a profile user token");
        return { userId, token: asString(asRecord(minted.json).plaintext, "profile user token") };
      };
      const admin = await makeUser("Profile admin", ["admin"]);
      const editor = await makeUser("Profile editor", [role]);
      const viewer = await makeUser("Profile viewer", ["viewer"]);
      const revision = 1;
      const edited = await api("PATCH", path, {
        apiKey: editor.token,
        body: {
          revision,
          name: "Independent Coder",
          description: "Local instructions",
          agentDefaults: { role: "local-coder", capabilities: ["local"], maxTasks: 2 },
          files: {
            claudeMd: "Local worker instructions",
            setupScript: "echo inert-profile-script",
          },
        },
      });
      expectStatus(edited, [200], "edit an independent profile with its write permission");
      const updated = asRecord(edited.json);
      expect(
        updated.revision === 2 &&
          updated.name === "Independent Coder" &&
          updated.description === "Local instructions" &&
          asRecord(updated.agentDefaults).role === "local-coder" &&
          asRecord(updated.agentDefaults).isLead === false &&
          asRecord(updated.files).claudeMd === "Local worker instructions" &&
          asRecord(updated.files).soulMd === asRecord(before.files).soulMd &&
          updated.hasSetupScript === true,
        "the profile update lost a changed field or an omitted nested field",
      );
      expect(
        db.get<{ updated_by: string }>(sql`SELECT updated_by FROM agent_profiles WHERE id = ${id}`)
          ?.updated_by === editor.userId,
        "profile attribution did not use the authenticated user",
      );
      const saved = stored();
      expectStatus(
        await api("PATCH", path, {
          body: { revision: 2, files: { claudeMd: "Local worker instructions" } },
        }),
        [200],
        "accept an unchanged profile",
      );
      expect(stored() === saved, "an unchanged edit changed the revision or audit columns");
      for (const [method, body, status] of [
        ["PATCH", { revision: 1, description: "stale" }, 409],
        ["DELETE", { revision: 1 }, 409],
        ["PATCH", { description: "missing revision" }, 400],
        ["DELETE", { revision: 0 }, 400],
        ["PATCH", { revision: 2, agentDefaults: { role: "lead" } }, 400],
        ["PATCH", { revision: 2, files: { claudeMd: "x".repeat(262_145) } }, 400],
        ["PATCH", { revision: 2, name: `local-${peer}` }, 409],
        ["PATCH", { revision: 2, isLead: true }, 400],
      ] as const) {
        expectStatus(
          await api(method, path, { body }),
          [status],
          "reject an invalid profile write",
        );
        expect(stored() === saved, "a rejected write changed the profile");
      }
      for (const method of ["PATCH", "DELETE"]) {
        expectStatus(
          await api(method, path, { apiKey: viewer.token, body: { revision: 2 } }),
          [403],
          "refuse a user without profile write permission",
        );
        expectStatus(
          await api(method, `/api/agent-profiles/${crypto.randomUUID()}`, {
            body: { revision: 1 },
          }),
          [404],
          "report an absent profile to an authorized caller",
        );
      }

      const controller = await api("POST", "/api/runtime-controllers", {
        body: { name: "independent-profile-controller", kind: "docker", placement: "remote" },
      });
      expectStatus(controller, [200], "create an offline controller");
      const pool = await api("POST", "/api/runtime-pools", {
        body: {
          name: "independent-profile-pool",
          kind: "docker",
          placements: [asRecord(asRecord(controller.json).controller).id],
          image: "e2e-api-only",
          lifecycle: "per-task",
          maxRuntimes: 1,
        },
      });
      expectStatus(pool, [200], "create an offline worker pool");
      const poolId = asString(asRecord(asRecord(pool.json).pool).id, "offline pool ID");
      const created = await api("POST", `/api/runtime-pools/${poolId}/agents`, {
        body: { name: "independent-profile-worker", agentProfile: { id, revision: 2 } },
      });
      expectStatus(created, [200], "create a worker from the independent profile");
      const worker = asRecord(asRecord(created.json).agent);
      const workerId = asString(worker.id, "worker ID");
      expect(
        worker.sourceAgentProfileId === id &&
          worker.sourceAgentProfileRevision === 2 &&
          worker.claudeMd === "Local worker instructions" &&
          !worker.setupScript,
        "the worker lost the reviewed copy or executed an unapproved setup choice",
      );
      const workerState = () =>
        JSON.stringify({
          agent: db.get(sql`SELECT * FROM agents WHERE id = ${workerId}`),
          versions: db.query(
            sql`SELECT * FROM context_versions WHERE "agentId" = ${workerId} ORDER BY id`,
          ),
        });
      const workerBefore = workerState();
      const lead = await registerLead({ ...ctx, api }, `profile-controls-lead-${ctx.nonce}`);
      const leadMcp = await fixture.connectMcp(lead);
      const workerMcp = await fixture.connectMcp(workerId);
      try {
        for (const tool of ["agent-profile-update", "agent-profile-delete"]) {
          const denied = await workerMcp.callTool(tool, { id, revision: 2 });
          expect(denied.isError === true, "an ordinary worker changed an independent profile");
          const stale = await leadMcp.callTool(tool, { id, revision: 1 });
          expect(
            stale.isError === true && asRecord(stale.structuredContent).status === 409,
            "MCP did not preserve the stale revision error",
          );
        }
        const changed = await leadMcp.callTool("agent-profile-update", {
          id,
          revision: 2,
          files: { claudeMd: "Future worker instructions" },
        });
        expect(
          changed.isError !== true &&
            asRecord(asRecord(changed.structuredContent).profile).revision === 3 &&
            asRecord((await read()).files).claudeMd === "Future worker instructions",
          "MCP did not update the independent profile",
        );
        const removedPeer = await leadMcp.callTool("agent-profile-delete", {
          id: peer,
          revision: 1,
        });
        expect(
          removedPeer.isError !== true && asRecord(removedPeer.structuredContent).deleted === true,
          "MCP did not delete an independent profile",
        );
      } finally {
        await workerMcp.close();
        await leadMcp.close();
      }

      // A page is agent-authored code. It writes as the page's agent, never with its viewer's
      // grants, and its viewer is not the person behind the write.
      const fixtureCtx = { ...ctx, api };
      const pageWorker = await registerWorker(fixtureCtx, `profile-page-worker-${ctx.nonce}`);
      const leadTask = await createAssignedTask(fixtureCtx, lead, `profile page ${ctx.nonce}`, {
        requestedByUserId: viewer.userId,
      });
      await claimTask(fixtureCtx, lead, leadTask);
      const createPage = async (agentId: string, label: string) => {
        const created = await api("POST", "/api/pages", {
          agentId,
          body: {
            slug: `profile-page-${label}-${ctx.nonce}`,
            title: "Profile page",
            body: "<p>hi</p>",
            contentType: "text/html",
            authMode: "authed",
          },
        });
        expectStatus(created, [201], "an agent creates a page");
        return asString(asRecord(created.json).id, "page ID");
      };
      // An admin user views pages through the proxy. The agent MCP transport refuses user
      // sessions, so MCP calls carry an operator viewer's session.
      const launchPage = async (pageId: string, apiKey?: string) => {
        const launch = await api("POST", `/api/pages/${pageId}/launch`, { apiKey });
        expectStatus(launch, [204], "launch a page session");
        const cookie =
          (launch.headers.getSetCookie?.()[0] ?? launch.headers.get("set-cookie") ?? "").split(
            ";",
          )[0] ?? "";
        return {
          proxy: { apiKey: null, headers: { Cookie: cookie, "X-Swarm-Page-Id": pageId } } as const,
          mcp: { "X-Page-Id": pageId, "X-Page-Session": cookie.slice(cookie.indexOf("=") + 1) },
        };
      };
      const updatedBy = () =>
        db.get<{ updated_by: string | null }>(
          sql`SELECT updated_by FROM agent_profiles WHERE id = ${id}`,
        )?.updated_by;
      const workerPageId = await createPage(pageWorker, "worker");
      const leadPageId = await createPage(lead, "lead");
      const workerPage = await launchPage(workerPageId, admin.token);
      const beforePages = stored();
      for (const [method, body] of [
        ["PATCH", { revision: 3, description: "Worker page edit" }],
        ["DELETE", { revision: 3 }],
      ] as const) {
        expectStatus(
          await api(method, `/@swarm${path}`, { ...workerPage.proxy, body }),
          [403],
          "a worker's page used its admin viewer's grants",
        );
      }
      // The page session wins over the transport agent: here the lead, whose own call may write.
      const workerPageMcp = await fixture.connectMcp(lead, {
        headers: (await launchPage(workerPageId)).mcp,
      });
      try {
        for (const [tool, args] of [
          ["agent-profile-update", { id, revision: 3, description: "Worker page edit" }],
          ["agent-profile-delete", { id, revision: 3 }],
        ] as const) {
          const denied = await workerPageMcp.callTool(tool, args);
          expect(
            denied.isError === true && asRecord(denied.structuredContent).status === 403,
            "a worker's page used its transport agent's grants over MCP",
          );
        }
      } finally {
        await workerPageMcp.close();
      }
      expect(stored() === beforePages, "a refused page write changed the profile");
      expectStatus(
        await api("PATCH", `/@swarm${path}`, {
          ...(await launchPage(leadPageId, admin.token)).proxy,
          body: { revision: 3, description: "Lead page edit" },
        }),
        [200],
        "a lead's page edits a profile as the lead",
      );
      expect(
        updatedBy() === viewer.userId,
        "a page write was not attributed through the page's agent",
      );
      // The transport agent is an ordinary worker. The page's lead still makes the write.
      const leadPageMcp = await fixture.connectMcp(pageWorker, {
        headers: (await launchPage(leadPageId)).mcp,
      });
      try {
        const changed = await leadPageMcp.callTool("agent-profile-update", {
          id,
          revision: 4,
          description: "Lead page MCP edit",
        });
        expect(
          changed.isError !== true &&
            asRecord(asRecord(changed.structuredContent).profile).revision === 5,
          "a lead's page did not edit a profile over MCP",
        );
      } finally {
        await leadPageMcp.close();
      }
      expect(
        updatedBy() === viewer.userId,
        "an MCP page write was not attributed through the page's agent",
      );
      expectStatus(
        await api("DELETE", path, { apiKey: editor.token, body: { revision: 5 } }),
        [200],
        "delete the source profile after worker creation",
      );
      expectStatus(await api("GET", path), [404], "the profile no longer exists");
      expect(
        workerState() === workerBefore,
        "a profile write or deletion changed the existing worker",
      );
      expectStatus(
        await api("PUT", `/api/agents/${workerId}/profile`, {
          body: { claudeMd: "Worker-specific instructions" },
        }),
        [200],
        "edit the worker after deleting its source",
      );
      const retained = await api("GET", `/api/agents/${workerId}`);
      expectStatus(retained, [200], "read the retained worker");
      expect(
        asRecord(retained.json).claudeMd === "Worker-specific instructions" &&
          asRecord(retained.json).sourceAgentProfileId === id &&
          asRecord(retained.json).sourceAgentProfileRevision === 2,
        "the worker lost its independent contents or source attribution",
      );
    } finally {
      await fixture.stop();
    }
  },
};

// Require a prior context write in the same transaction. Only the test worker can trip this fault.
function failSecondFile(engine: Engine) {
  const target = sql`EXISTS (SELECT 1 FROM agents WHERE id = NEW."agentId" AND name = 'copy-rollback')
    AND EXISTS (SELECT 1 FROM context_versions WHERE "agentId" = NEW."agentId")`;
  if (engine === "sqlite") {
    return [
      sql`CREATE TRIGGER fail_copy BEFORE INSERT ON context_versions WHEN ${target}
          BEGIN SELECT RAISE(ABORT, 'e2e_profile_copy_interrupted'); END`,
    ];
  }
  return [
    sql`CREATE FUNCTION fail_copy() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF ${target} THEN RAISE EXCEPTION 'e2e_profile_copy_interrupted'; END IF;
          RETURN NEW;
        END $$`,
    sql`CREATE TRIGGER fail_copy BEFORE INSERT ON context_versions
        FOR EACH ROW EXECUTE FUNCTION fail_copy()`,
  ];
}

export const extensionProfileCopyRollback: Scenario = {
  name: "extension-profile-copy-rollback",
  order: 174.6,
  async run(ctx) {
    const fixture = await ctx.startFixtureSut("base-db", {
      ...ctx.llm.env,
      RUNTIME_POOLS_ENABLED: "true",
    });
    const { api, db } = fixture;
    try {
      const agentProfile = await installCoder(fixture);
      expectStatus(
        await api("PUT", "/api/config", {
          body: { scope: "global", key: "TEMPLATE_ID", value: "official/coder", isSecret: false },
        }),
        [200, 201],
        "set a global template for ordinary workers",
      );
      const controller = await api("POST", "/api/runtime-controllers", {
        body: { name: "offline-controller", kind: "docker", placement: "remote" },
      });
      expectStatus(controller, [200], "create an offline controller");
      const pool = await api("POST", "/api/runtime-pools", {
        body: {
          name: "offline-pool",
          kind: "docker",
          placements: [asRecord(asRecord(controller.json).controller).id],
          image: "e2e-api-only",
          lifecycle: "per-task",
          maxRuntimes: 1,
        },
      });
      expectStatus(pool, [200], "create a pool");
      const poolId = asString(asRecord(asRecord(pool.json).pool).id, "pool ID");
      const create = () =>
        api("POST", `/api/runtime-pools/${poolId}/agents`, {
          body: { name: "copy-rollback", agentProfile },
        });
      await fixture.restart({ offline: failSecondFile(db.engine) });
      const history = () => db.query(sql`SELECT id FROM context_versions ORDER BY id`);
      const before = JSON.stringify(history());
      const failed = await create();
      expectStatus(failed, [500], "a failed copy must abort worker creation");
      expect(
        failed.text.includes("e2e_profile_copy_interrupted") ||
          (await fixture.log()).includes("e2e_profile_copy_interrupted"),
        "the test did not interrupt the second history write",
      );
      expect(
        !db.get(
          sql`SELECT id FROM agents WHERE name = 'copy-rollback' OR runtime_pool_id = ${poolId}`,
        ) && JSON.stringify(history()) === before,
        "a failed copy left a worker, binding or partial context history",
      );
      await fixture.restart({
        offline:
          db.engine === "sqlite"
            ? [sql`DROP TRIGGER fail_copy`]
            : [sql`DROP TRIGGER fail_copy ON context_versions`, sql`DROP FUNCTION fail_copy()`],
      });
      const retried = await create();
      expectStatus(retried, [200], "retry the identical request after removing the fault");
      const worker = asRecord(asRecord(retried.json).agent);
      expect(
        worker.runtimePoolId === poolId &&
          worker.status === "offline" &&
          worker.sourceAgentProfileId === agentProfile.id &&
          worker.sourceAgentProfileRevision === agentProfile.revision &&
          db.query(sql`SELECT id FROM context_versions WHERE "agentId" = ${worker.id}`).length >= 2,
        "the retry did not persist the worker, binding, provenance and context together",
      );
      // The entrypoint and runner both read resolved config before they load the worker's files.
      async function checkBootConfig() {
        const id = asString(worker.id, "worker id");
        const me = await api("GET", "/me", { agentId: id });
        expectStatus(me, [200], "read worker startup profile");
        expect(
          asRecord(me.json).sourceAgentProfileId === agentProfile.id,
          "worker lost its source",
        );
        const resolved = await api("GET", `/api/config/resolved?agentId=${id}&key=TEMPLATE_ID`, {
          agentId: id,
        });
        expectStatus(resolved, [200], "resolve worker config");
        expect(
          asRecord(resolved.json).suppressTemplate === true &&
            asRecords(resolved.json, "configs")[0]?.exportToEnv === false,
          "the resolved template can reach a profile worker",
        );
        // The released entrypoint reads the full list and only checks exportToEnv.
        const startup = await api("GET", `/api/config/resolved?agentId=${id}&includeSecrets=true`, {
          agentId: id,
        });
        expectStatus(startup, [200], "read the worker launch environment");
        const inherited = asRecords(startup.json, "configs").find(
          (row) => row.key === "TEMPLATE_ID",
        );
        expect(
          inherited?.value === "official/coder" && inherited.exportToEnv === false,
          "the previous entrypoint can export the global template",
        );
        const global = await api("GET", "/api/config/resolved?key=TEMPLATE_ID");
        expectStatus(global, [200], "read the global template");
        const [template] = asRecords(global.json, "configs");
        expect(
          template?.value === "official/coder" && template.exportToEnv !== false,
          "the profile changed the global template",
        );
      }
      await checkBootConfig();
      const invalid = crypto.randomUUID();
      const skillsPath = `/api/agents/${worker.id}/skills`;
      const currentSkills = await api("GET", skillsPath);
      expectStatus(currentSkills, [200], "read worker subscriptions");
      const [installed] = asRecords(currentSkills.json, "skills");
      const skillId = asString(installed?.id, "installed skill");
      // Enabled packages classify drift at startup. Use a disabled package to keep the conflict.
      const owner = await api("POST", "/api/extensions/install", {
        body: { template: "task-digest" },
      });
      expectStatus(owner, [200], "install a disabled package");
      const ownerId = asString(asRecord(asRecord(owner.json).extension).id, "disabled package");
      expect(
        db.query(sql`SELECT id FROM extension_assets WHERE kind = 'skill' AND "assetId" = ${skillId}
          AND state = 'managed'`).length === 1,
        "the default skill must have its original built-in owner",
      );
      await fixture.restart({
        offline: [
          sql`INSERT INTO extension_assets (id, "extensionId", kind, "assetId", name, "seededHash")
            VALUES (${crypto.randomUUID()}, ${ownerId}, 'skill', ${skillId}, 'duplicate', 'invalid')`,
          sql`INSERT INTO agent_profiles (id, name, description, payload, revision, "createdAt", "updatedAt")
              SELECT ${invalid}, 'invalid-profile', description, '{}', revision, "createdAt", "updatedAt"
              FROM agent_profiles WHERE id = ${agentProfile.id}`,
        ],
      });
      await checkBootConfig();
      expect(
        db.query(sql`SELECT id FROM extension_assets WHERE kind = 'skill' AND "assetId" = ${skillId}
          AND state = 'managed'`).length === 2,
        "the test needs two conflicting skill links after restart",
      );
      for (const path of [skillsPath, `${skillsPath}/bundle`]) {
        const sync = await api("GET", path);
        expectStatus(sync, [200], "a conflicting owner must not block worker sync");
        const skill = asRecords(sync.json, "skills").find((row) => row.id === skillId);
        expect(skill, `${path} lost the worker subscription`);
        expect(!Object.hasOwn(skill, "managedBy"), `${path} reported an unverified owner`);
        expect(skill.content === installed?.content, `${path} changed the skill content`);
      }
      const listed = await api("GET", "/api/agent-profiles");
      expectStatus(listed, [200], "list profiles with one invalid record");
      const profiles = asRecords(listed.json, "profiles");
      const bad = profiles.find((row) => row.id === invalid);
      expect(
        bad?.available === false &&
          bad.hasSetupScript === false &&
          bad.canEdit === false &&
          profiles.some((row) => row.id === agentProfile.id && row.available === true),
        "invalid profile affected a valid selection",
      );
      expectStatus(
        await api("GET", `/api/agent-profiles/${invalid}`),
        [422],
        "refuse invalid preview",
      );
      const rejected = await api("POST", `/api/runtime-pools/${poolId}/agents`, {
        body: { name: "invalid-copy", agentProfile: { ...agentProfile, id: invalid } },
      });
      expectStatus(rejected, [400], "reject an invalid stored profile before copying");
      expect(
        !db.get(sql`SELECT id FROM agents WHERE name = 'invalid-copy'`),
        "invalid profile created a worker",
      );
    } finally {
      await fixture.stop();
    }
  },
};
