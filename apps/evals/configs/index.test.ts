import { describe, expect, test } from "bun:test";
import {
  harnessModelIds,
  openAICompatibleProvider,
  providerForModel,
} from "@desplega/model-catalog";
import snapshot from "../../../src/be/modelsdev-cache.json";
import { configs, DEFAULT_CONFIG_IDS } from "./index.ts";

/** Frozen naming contract (v6 §0.14). */
const NAMING_RE = /^(claude|pi|opencode|codex)-[a-z0-9][a-z0-9.-]*$/;

describe("config catalog invariants (v6 §0.14 / §10)", () => {
  test("every codex model the committed catalog lists since gpt-5.4 has a codex config", () => {
    // Refreshing src/be/modelsdev-cache.json with a new codex model fails this
    // until the model gets a config, so the catalog and the configs cannot drift.
    const openai = (snapshot as { openai: { models: Record<string, { release_date?: string }> } })
      .openai.models;
    const pinned = new Set(configs.filter((c) => c.provider === "codex").map((c) => c.model));
    const missing = harnessModelIds("codex", openai).filter(
      (id) => (openai[id]?.release_date ?? "") >= "2026-03-01" && !pinned.has(id),
    );
    expect(missing).toEqual([]);
  });

  test("ids are unique", () => {
    const ids = configs.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("every id matches the frozen naming regex", () => {
    for (const c of configs) {
      expect(c.id).toMatch(NAMING_RE);
    }
  });

  test("each id's provider prefix matches the entry's provider field", () => {
    for (const c of configs) {
      expect(c.id.startsWith(`${c.provider}-`)).toBe(true);
    }
  });

  test("DEFAULT_CONFIG_IDS is exactly the frozen trio, all present in the catalog", () => {
    expect(DEFAULT_CONFIG_IDS).toEqual([
      "claude-haiku",
      "pi-deepseek-flash",
      "opencode-gemini-flash",
    ]);
    const ids = new Set(configs.map((c) => c.id));
    for (const id of DEFAULT_CONFIG_IDS) {
      expect(ids.has(id)).toBe(true);
    }
  });

  test("no catalog entry sets env — creds flow only through credentialsForConfig", () => {
    for (const c of configs) {
      expect(c.env).toBeUndefined();
    }
  });

  test("no catalog entry sets modelTier — tiers would grade a moving target", () => {
    for (const c of configs) {
      expect(c.modelTier).toBeUndefined();
    }
  });

  test("pi/opencode entries pin concrete openrouter/- or registry-prefixed models (or a moving alias)", () => {
    for (const c of configs) {
      if (c.provider !== "pi" && c.provider !== "opencode") continue;
      if (c.modelAlias) {
        expect(c.modelAlias.startsWith("latest:openrouter/")).toBe(true);
        continue;
      }
      expect(c.model).toBeDefined();
      expect(c.model?.startsWith("openrouter/") || providerForModel(c.model) !== undefined).toBe(
        true,
      );
    }
  });

  test("every helmcode/ config names a model in the Helmcode registry", () => {
    const helmcode = configs.filter((c) => c.model?.startsWith("helmcode/"));
    expect(helmcode.length).toBe(5);
    const served = new Set(openAICompatibleProvider("helmcode")?.models.map((m) => m.id));
    for (const c of helmcode) {
      expect(c.provider).toBe("pi");
      expect(served.has(c.model?.slice("helmcode/".length) ?? "")).toBe(true);
    }
  });
});
