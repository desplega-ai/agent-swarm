import { editDbFixture, loadDbFixture } from "../db";
import { type ApiClient, asRecord, expect, expectStatus } from "../http";
import type { Scenario } from "../run";

// The shipped `<harness>-<tier>` profiles follow the tier map on upgrade, and an
// operator's edit stays. The base fixture holds the seeds an older release wrote
// (codex smart gpt-6.1-sol, ultra gpt-6-astra, ...). Before the API boots on it,
// this scenario edits two of them the way an operator would:
//   - codex-ultra: effort set           -> kept, old model and all
//   - cursor-smol: a fallback list set  -> kept
//   - dsh-smart: a malformed fallback list, opencode-smart: a malformed effort.
//     Parsing reads both back as none, but the stored row is not the seed's:
//     kept, and their `seed` badge reads `edited`, not `refresh-pending`.
// The untouched seeds move to today's map. The main API pins the fresh-DB values
// and the `seed` status: a fresh seed reads `default`, an edit `edited`, and a
// PATCH with `seed.defaults` resets it.
const TODAY: Record<string, string> = {
  "codex-smart": "gpt-6.2-sol",
  "codex-ultra": "gpt-6.3-astra",
  "claude-managed-ultra": "claude-fable-5-2",
  "pi-smart": "openrouter/moonshotai/kimi-k3.1-pro",
  "pi-regular": "openrouter/deepseek/deepseek-v4.1-flash-1214",
  "pi-ultra": "openrouter/anthropic/claude-opus-5.6",
  "cursor-regular": "claude-sonnet-5-6",
  "cursor-smart": "claude-opus-5-6",
  "cursor-ultra": "claude-fable-5-2",
};

async function profile(api: ApiClient, name: string): Promise<Record<string, unknown>> {
  const response = await api("GET", `/api/model-profiles/${name}`);
  expectStatus(response, [200], `read profile ${name}`);
  return asRecord(response.json);
}

export const upgradeSeededModelProfiles: Scenario = {
  name: "upgrade-seeded-model-profiles",
  order: 9_156,
  async run(ctx) {
    for (const [name, model] of Object.entries(TODAY)) {
      const fresh = await profile(ctx.api, name);
      expect(fresh.model === model, `fresh DB: ${name} is ${String(fresh.model)}, not ${model}`);
    }

    const seedState = async (api: ApiClient, name: string) =>
      asRecord((await profile(api, name)).seed).state;
    const seed = asRecord((await profile(ctx.api, "claude-smart")).seed);
    expect(
      seed.source === "tier" && seed.tier === "smart" && seed.state === "default",
      `fresh DB: claude-smart seed is ${JSON.stringify(seed)}`,
    );
    const reset = { body: asRecord(seed.defaults) };
    try {
      expectStatus(
        await ctx.api("PATCH", "/api/model-profiles/claude-smart", { body: { effort: "high" } }),
        [200],
        "edit claude-smart",
      );
      const state = await seedState(ctx.api, "claude-smart");
      expect(state === "edited", `claude-smart after an edit reads ${String(state)}`);
    } finally {
      expectStatus(
        await ctx.api("PATCH", "/api/model-profiles/claude-smart", reset),
        [200],
        "reset claude-smart to seed.defaults",
      );
    }
    const resetState = await seedState(ctx.api, "claude-smart");
    expect(resetState === "default", `claude-smart after a reset reads ${String(resetState)}`);

    // A model the tier once shipped is `refresh-pending`: the next boot moves it.
    const codexDefaults = {
      body: asRecord(asRecord((await profile(ctx.api, "codex-smart")).seed).defaults),
    };
    try {
      expectStatus(
        await ctx.api("PATCH", "/api/model-profiles/codex-smart", {
          body: { model: "gpt-6.1-sol" },
        }),
        [200],
        "set codex-smart to a retired seed model",
      );
      const pending = await seedState(ctx.api, "codex-smart");
      expect(
        pending === "refresh-pending",
        `codex-smart on a retired model reads ${String(pending)}`,
      );
    } finally {
      expectStatus(
        await ctx.api("PATCH", "/api/model-profiles/codex-smart", codexDefaults),
        [200],
        "reset codex-smart to seed.defaults",
      );
    }

    const edited = editDbFixture(await loadDbFixture("base-db"), "seeded-model-profiles", (db) => {
      const model = (name: string) =>
        db.get<{ model: string }>("SELECT model FROM model_profiles WHERE name = ?", [name])?.model;
      const before = {
        codexSmart: model("codex-smart"),
        codexUltra: model("codex-ultra"),
        cursorSmol: model("cursor-smol"),
        dshSmart: model("dsh-smart"),
        opencodeSmart: model("opencode-smart"),
      };
      expect(
        before.codexSmart !== TODAY["codex-smart"] && before.codexUltra !== TODAY["codex-ultra"],
        `base fixture already holds today's codex seeds: ${JSON.stringify(before)}`,
      );
      const set = (sql: string, name: string) =>
        expect(db.run(sql, [name]) === 1, `base fixture: no ${name} profile`);
      // The seed a later release wrote than the base fixture's: a dated flash.
      set(
        "UPDATE model_profiles SET model = 'openrouter/deepseek/deepseek-v4.1-flash-1017' WHERE name = ?",
        "pi-regular",
      );
      set("UPDATE model_profiles SET effort = 'high' WHERE name = ?", "codex-ultra");
      set(
        `UPDATE model_profiles SET fallbacks = '["cursor-regular"]' WHERE name = ?`,
        "cursor-smol",
      );
      set(`UPDATE model_profiles SET fallbacks = '{"k":"x"}' WHERE name = ?`, "dsh-smart");
      set("UPDATE model_profiles SET effort = 'legacy-effort' WHERE name = ?", "opencode-smart");
      return before;
    });
    const fixture = await ctx.startFixtureSut(edited.fixture);
    try {
      for (const name of [
        "codex-smart",
        "claude-managed-ultra",
        "pi-smart",
        "pi-regular",
        "pi-ultra",
        "cursor-regular",
        "cursor-smart",
        "cursor-ultra",
      ]) {
        const row = await profile(fixture.api, name);
        expect(
          row.model === TODAY[name] && row.effort === null,
          `${name}: an untouched seed stayed at ${String(row.model)} (effort ${String(row.effort)})`,
        );
        const state = asRecord(row.seed).state;
        expect(state === "default", `${name}: a moved seed reads ${String(state)}`);
      }
      const editedState = await seedState(fixture.api, "codex-ultra");
      expect(editedState === "edited", `codex-ultra: an edited seed reads ${String(editedState)}`);
      const ultra = await profile(fixture.api, "codex-ultra");
      expect(
        ultra.model === edited.result.codexUltra && ultra.effort === "high",
        `codex-ultra: an operator's edit was overwritten: ${String(ultra.model)} / ${String(ultra.effort)}`,
      );
      const smol = await profile(fixture.api, "cursor-smol");
      expect(
        smol.model === edited.result.cursorSmol &&
          JSON.stringify(smol.fallbacks) === '["cursor-regular"]',
        `cursor-smol: an operator's edit was overwritten: ${String(smol.model)} / ${JSON.stringify(smol.fallbacks)}`,
      );
      // A malformed column parses to none; the badge still reads the stored row.
      for (const [name, oldModel] of [
        ["dsh-smart", edited.result.dshSmart],
        ["opencode-smart", edited.result.opencodeSmart],
      ] as const) {
        const row = await profile(fixture.api, name);
        const state = asRecord(row.seed).state;
        expect(
          row.model === oldModel && state === "edited",
          `${name}: a malformed stored column reads ${String(row.model)} / seed ${String(state)}`,
        );
      }
    } finally {
      await fixture.stop();
    }
  },
};
