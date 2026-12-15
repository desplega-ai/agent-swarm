import { type Engine, sql } from "../db";
import { type ApiClient, asRecord, asRecords, asString, expect, expectStatus } from "../http";
import type { FixtureSut, Scenario, ScenarioContext } from "../run";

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
            asRecords(resolved.json, "configs")[0]?.exportToEnv !== false,
          "the entrypoint can restore the inherited template",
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
      const conflictingLinks = ["duplicate-one", "duplicate-two"].map(
        (name) =>
          sql`INSERT INTO extension_assets (id, "extensionId", kind, "assetId", name, "seededHash")
            VALUES (${crypto.randomUUID()}, ${ownerId}, 'skill', ${skillId}, ${name}, 'invalid')`,
      );
      await fixture.restart({
        offline: [
          ...conflictingLinks,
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
