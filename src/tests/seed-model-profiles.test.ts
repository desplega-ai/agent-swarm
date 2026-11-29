// The shipped `<harness>-<tier>` seeds, and migration 220's profiles made from
// agents' MODEL_OVERRIDE + REASONING_EFFORT_OVERRIDE.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import {
  closeDb,
  createAgent,
  getDb,
  getDbClient,
  getSwarmConfigs,
  initDb,
  upsertSwarmConfig,
} from "../be/db";
import { getModelProfileByName, listModelProfiles } from "../be/db/model-profiles";
import { recordClaimModelResolution } from "../be/model-tier-resolution";
import {
  RETIRED_TIER_SEEDS,
  reconcileSeededModelProfiles,
  seedModelProfiles,
  withProfileSeeds,
} from "../be/seed-model-profiles";
import {
  DEFAULT_MODEL_TIER_MAP,
  type MODEL_TIERS,
  type ModelTier,
  type ProviderName,
} from "../types";

const TEST_DB_PATH = "./test-seed-model-profiles.sqlite";

async function removeDbFiles(path: string): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(path + suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

/** The part of migration 220 that turns agent overrides into profiles. */
function agentOverrideMigrationSql(): string {
  const sql = readFileSync(
    join(import.meta.dir, "../be/migrations/220_model_profiles.sql"),
    "utf8",
  );
  return sql.slice(sql.indexOf("CREATE TEMP TABLE _model_profile_overrides"));
}

beforeAll(async () => {
  await removeDbFiles(TEST_DB_PATH);
  initDb(TEST_DB_PATH);
});

afterAll(async () => {
  closeDb();
  await removeDbFiles(TEST_DB_PATH);
});

beforeEach(async () => {
  const client = getDbClient();
  // References first: migration 220's triggers refuse deleting a named profile.
  await client.run("DELETE FROM agent_tasks");
  await client.run("DELETE FROM swarm_config");
  await client.run("DELETE FROM swarm_repos");
  await client.run("DELETE FROM agents");
  await client.run("DELETE FROM model_profiles");
});

describe("tier seeds", () => {
  test("one profile per harness and tier, copied from the tier map; none for acp", async () => {
    expect(await seedModelProfiles()).toBe(44);
    const profiles = await listModelProfiles();
    expect(profiles).toHaveLength(44);
    expect(profiles.some((p) => p.harness === "acp")).toBe(false);
    for (const profile of profiles) {
      const tier = profile.seededFrom?.replace("tier:", "") as (typeof MODEL_TIERS)[number];
      expect(profile.name).toBe(`${profile.harness}-${tier}`);
      expect(profile.model).toBe(DEFAULT_MODEL_TIER_MAP[profile.harness as ProviderName][tier]);
      expect(profile.effort).toBeNull();
    }
    expect((await getModelProfileByName("claude-smart"))?.model).toBe("opus");
    expect((await getModelProfileByName("codex-smart"))?.model).toBe("gpt-6.2-sol");
    expect((await getModelProfileByName("codex-ultra"))?.model).toBe("gpt-6.2-astra");
    expect((await getModelProfileByName("claude-managed-ultra"))?.model).toBe("claude-fable-5-2");
    // A fresh DB has nothing to move.
    expect(await reconcileSeededModelProfiles()).toBe(0);
  });

  test("a malformed stored effort or fallback list is an edit, not an untouched seed", async () => {
    await seedModelProfiles();
    const client = getDbClient();
    // Parsing reads both columns back as none; the stored row still differs from the seed.
    await client.run(
      `UPDATE model_profiles SET model = 'gpt-6.1-sol', fallbacks = '{"k":"x"}' WHERE name = 'codex-smart'`,
    );
    await client.run(
      "UPDATE model_profiles SET model = 'gpt-6-astra', effort = 'legacy-effort' WHERE name = 'codex-ultra'",
    );
    // Positive control: an untouched old seed still moves.
    await client.run("UPDATE model_profiles SET model = 'gpt-5.4-mini' WHERE name = 'cursor-smol'");

    const states = Object.fromEntries(
      (await withProfileSeeds(await listModelProfiles()))
        .filter((p) => ["codex-smart", "codex-ultra", "cursor-smol"].includes(p.name))
        .map((p) => [p.name, p.seed?.state]),
    );
    expect(states).toEqual({
      "codex-smart": "edited",
      "codex-ultra": "edited",
      "cursor-smol": "refresh-pending",
    });

    expect(await reconcileSeededModelProfiles()).toBe(1);
    expect((await getModelProfileByName("codex-smart"))?.model).toBe("gpt-6.1-sol");
    expect((await getModelProfileByName("codex-ultra"))?.model).toBe("gpt-6-astra");
    expect((await getModelProfileByName("cursor-smol"))?.model).toBe(
      DEFAULT_MODEL_TIER_MAP.cursor.smol,
    );
  });

  test("a global MODEL_TIER row overrides the seed's model; reseeding moves only untouched seeds", async () => {
    await upsertSwarmConfig({
      scope: "global",
      key: "MODEL_TIER_CLAUDE_SMART",
      value: "claude-opus-5-5",
    });
    await seedModelProfiles();
    expect((await getModelProfileByName("claude-smart"))?.model).toBe("claude-opus-5-5");

    await getDbClient().run(
      "UPDATE model_profiles SET model = 'edited' WHERE name = 'claude-regular'",
    );
    expect(await seedModelProfiles()).toBe(0);
    expect((await getModelProfileByName("claude-regular"))?.model).toBe("edited");

    // An existing DB from an older release: codex-smart still holds the seed's
    // old model, codex-ultra holds an old seed model plus an operator's effort,
    // cursor-smol an old model an operator typed with a fallback list.
    const client = getDbClient();
    await client.run("UPDATE model_profiles SET model = 'gpt-6.1-sol' WHERE name = 'codex-smart'");
    await client.run(
      "UPDATE model_profiles SET model = 'gpt-6-astra', effort = 'high' WHERE name = 'codex-ultra'",
    );
    await client.run(
      `UPDATE model_profiles SET model = 'gpt-5.4-mini', fallbacks = '["cursor-regular"]' WHERE name = 'cursor-smol'`,
    );
    // A global tier row pins the target: claude-managed-ultra moves to it, not the map.
    await client.run(
      "UPDATE model_profiles SET model = 'claude-fable-5' WHERE name = 'claude-managed-ultra'",
    );
    await upsertSwarmConfig({
      scope: "global",
      key: "MODEL_TIER_CLAUDE_MANAGED_ULTRA",
      value: "claude-fable-5-1",
    });

    // The `seed` badge agrees with the refresh: it marks pending exactly the
    // rows the refresh moves, and the tier row's model is the default.
    const seedStates = async () =>
      Object.fromEntries(
        (await withProfileSeeds(await listModelProfiles()))
          .filter((p) =>
            /^(claude-(smart|regular)|claude-managed-ultra|codex-(smart|ultra)|cursor-smol)$/.test(
              p.name,
            ),
          )
          .map((p) => [p.name, p.seed?.state]),
      );
    expect(await seedStates()).toEqual({
      "claude-smart": "default",
      "claude-regular": "edited",
      "claude-managed-ultra": "refresh-pending",
      "codex-smart": "refresh-pending",
      "codex-ultra": "edited",
      "cursor-smol": "edited",
    });

    expect(await reconcileSeededModelProfiles()).toBe(2);
    expect(await seedStates()).toMatchObject({
      "claude-managed-ultra": "default",
      "codex-smart": "default",
    });
    expect((await getModelProfileByName("codex-smart"))?.model).toBe("gpt-6.2-sol");
    expect(await getModelProfileByName("codex-ultra")).toMatchObject({
      model: "gpt-6-astra",
      effort: "high",
    });
    expect((await getModelProfileByName("cursor-smol"))?.model).toBe("gpt-5.4-mini");
    expect((await getModelProfileByName("claude-managed-ultra"))?.model).toBe("claude-fable-5-1");
    expect((await getModelProfileByName("claude-regular"))?.model).toBe("edited");
    expect(await reconcileSeededModelProfiles()).toBe(0);

    // A retired model is never the current one, or the seed would move a row to itself.
    for (const [harness, tiers] of Object.entries(RETIRED_TIER_SEEDS)) {
      for (const [tier, models] of Object.entries(tiers ?? {})) {
        const current = DEFAULT_MODEL_TIER_MAP[harness as ProviderName][tier as ModelTier];
        expect({ harness, tier, retired: models.includes(current) }).toEqual({
          harness,
          tier,
          retired: false,
        });
      }
    }
  });
});

describe("migration 220: profiles from agent overrides", () => {
  async function agentWith(
    name: string,
    harnessProvider: ProviderName,
    model?: string,
    effort?: string,
  ): Promise<string> {
    const agent = await createAgent({ name, isLead: false, status: "idle", harnessProvider });
    if (model) {
      await upsertSwarmConfig({
        scope: "agent",
        scopeId: agent.id,
        key: "MODEL_OVERRIDE",
        value: model,
      });
    }
    if (effort) {
      await upsertSwarmConfig({
        scope: "agent",
        scopeId: agent.id,
        key: "REASONING_EFFORT_OVERRIDE",
        value: effort,
      });
    }
    return agent.id;
  }

  test("dedupes by (harness, model, effort) and makes each the agent's default", async () => {
    const a = await agentWith("m-a", "claude", "claude-opus-5-5", "high");
    const b = await agentWith("m-b", "claude", "claude-opus-5-5", "high");
    const c = await agentWith("m-c", "codex", "gpt-6.1-sol", "xhigh");
    const d = await agentWith("m-d", "claude", "openrouter/vendor/model:free");
    const skipped = [
      await agentWith("m-acp", "acp", "some-acp-model"),
      await agentWith("m-alias", "claude", "latest:anthropic/opus"),
      await agentWith("m-none", "claude"),
    ];

    getDb().exec(agentOverrideMigrationSql());

    const profiles = await listModelProfiles();
    expect(profiles.map((p) => [p.name, p.harness, p.model, p.effort])).toEqual([
      ["claude-openrouter-vendor-model-free", "claude", "openrouter/vendor/model:free", null],
      ["claude-opus-5-5-high", "claude", "claude-opus-5-5", "high"],
      ["codex-gpt-6.1-sol-xhigh", "codex", "gpt-6.1-sol", "xhigh"],
    ]);
    expect(profiles.every((p) => p.seededFrom === "agent-config" && p.allowCustomModel)).toBe(true);
    expect((await withProfileSeeds(profiles)).map((p) => p.seed)).toEqual(
      profiles.map(() => ({ source: "agent-config" })),
    );

    const defaults = await getSwarmConfigs({ scope: "agent", key: "MODEL_PROFILE" });
    expect(Object.fromEntries(defaults.map((row) => [row.scopeId, row.value]))).toEqual({
      [a]: "claude-opus-5-5-high",
      [b]: "claude-opus-5-5-high",
      [c]: "codex-gpt-6.1-sol-xhigh",
      [d]: "claude-openrouter-vendor-model-free",
    });
    expect(defaults.every((row) => row.exportToEnv === false)).toBe(true);
    expect(defaults.some((row) => skipped.includes(row.scopeId ?? ""))).toBe(false);
  });

  test("an overridden agent's untiered task resolves to the same model and effort as before", async () => {
    const id = await agentWith("m-same", "codex", "gpt-6.1-sol", "xhigh");
    getDb().exec(agentOverrideMigrationSql());
    const task = await getDbClient().get<{ id: string }>(
      `INSERT INTO agent_tasks (id, agentId, task, status, source, createdAt, lastUpdatedAt)
       VALUES ('t-same', ?, 'work', 'pending', 'mcp', '2026-01-01', '2026-01-01') RETURNING id`,
      [id],
    );
    const fields = await recordClaimModelResolution(
      { id: task?.id ?? "" },
      { id, harnessProvider: "codex" },
    );
    expect(fields).toMatchObject({
      resolvedModel: "gpt-6.1-sol",
      modelSource: "profile:agent-default",
      resolvedProfile: "codex-gpt-6.1-sol-xhigh",
      effort: "xhigh",
    });
  });
});
