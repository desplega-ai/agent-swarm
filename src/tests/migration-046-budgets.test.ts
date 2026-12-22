import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { closeDb, getDbClient, initDb } from "../be/db";
import { loadModelsDevCache } from "../be/modelsdev-cache";
import { seedPricingFromModelsDev } from "../be/seed-pricing";
import { codexModelPricingTable } from "../providers/codex-models";

const TEST_DB_PATH = "./test-migration-046.sqlite";

async function removeDbFiles(path: string): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(path + suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
  }
}

beforeAll(async () => {
  initDb(TEST_DB_PATH);
  // Mirror API boot: new releases are snapshot-seeded, not new migrations.
  await seedPricingFromModelsDev({ quiet: true });
});

afterAll(async () => {
  closeDb();
  await removeDbFiles(TEST_DB_PATH);
});

interface PricingRow {
  provider: string;
  model: string;
  token_class: string;
  effective_from: number;
  price_per_million_usd: number;
  createdAt: number;
  lastUpdatedAt: number;
}

describe("migration 046 — budgets and pricing", () => {
  test("budgets CHECK constraints reject invalid scope and negative budget", async () => {
    const client = getDbClient();
    // Valid global row.
    await client.run(
      "INSERT INTO budgets (scope, scope_id, daily_budget_usd, createdAt, lastUpdatedAt) VALUES (?, ?, ?, ?, ?)",
      ["global", "", 10.0, 0, 0],
    );

    // Round-trip
    const row = await client.get<{ scope: string; scope_id: string; daily_budget_usd: number }>(
      "SELECT scope, scope_id, daily_budget_usd FROM budgets WHERE scope = 'global'",
    );
    expect(row?.scope).toBe("global");
    expect(row?.scope_id).toBe("");
    expect(row?.daily_budget_usd).toBe(10.0);

    // Inserting another row with same PK fails.
    await expect(
      client.run(
        "INSERT INTO budgets (scope, scope_id, daily_budget_usd, createdAt, lastUpdatedAt) VALUES (?, ?, ?, ?, ?)",
        ["global", "", 5.0, 0, 0],
      ),
    ).rejects.toThrow();

    // Invalid scope rejected by CHECK.
    await expect(
      client.run(
        "INSERT INTO budgets (scope, scope_id, daily_budget_usd, createdAt, lastUpdatedAt) VALUES (?, ?, ?, ?, ?)",
        ["not-a-scope", "x", 1.0, 0, 0],
      ),
    ).rejects.toThrow();

    // Negative budget rejected by CHECK.
    await expect(
      client.run(
        "INSERT INTO budgets (scope, scope_id, daily_budget_usd, createdAt, lastUpdatedAt) VALUES (?, ?, ?, ?, ?)",
        ["agent", "agent-x", -1, 0, 0],
      ),
    ).rejects.toThrow();
  });

  test("every CODEX_MODEL_PRICING entry has priced rows for input / cached_input / output", async () => {
    const client = getDbClient();

    // No exact-rate equality here: effective_from=0 rows are frozen history
    // (migrations 046/114 captured launch rates), while CODEX_MODEL_PRICING
    // tracks the live models.dev snapshot and gets corrected over time —
    // OpenAI repriced the GPT-5.6 tier after launch. Rate truth at lookup
    // time comes from newer effective_from rows (runtime refresh); the
    // worker-local table is advisory and agentswarm.cost.drift.usd is the
    // watchdog. This test pins seed COVERAGE, not rate sync.
    for (const model of Object.keys(codexModelPricingTable())) {
      for (const tokenClass of ["input", "cached_input", "output"] as const) {
        const row = await client.get<PricingRow>(
          "SELECT * FROM pricing WHERE provider = 'codex' AND model = ? AND token_class = ? AND effective_from = ?",
          [model, tokenClass, 0],
        );
        expect(row).toBeDefined();
        expect(row?.price_per_million_usd).toBeGreaterThan(0);
      }
    }
  });

  test("pricing seed retains Mythos 5 and advances the Fable (5.2) and Mythos (5.1) shortnames", async () => {
    const client = getDbClient();
    const result = await seedPricingFromModelsDev({ quiet: true });
    expect(result.modelsdevFound).toBe(true);

    const previousMythosPrices = {
      input: 10,
      cached_input: 1,
      cache_write: 12.5,
      output: 50,
    } as const;
    const previousMythosKeys = [
      ["claude", "claude-mythos-5"],
      ["claude-managed", "claude-mythos-5"],
    ] as const;
    const currentShortnamePrices = {
      fable: { input: 8, cached_input: 0.2, cache_write: 10, output: 40 },
      mythos: { input: 10, cached_input: 0.25, cache_write: 12.5, output: 50 },
    } as const;
    const currentShortnameKeys = [
      ["claude", "fable"],
      ["claude-managed", "fable"],
      ["pi", "fable"],
      ["claude", "mythos"],
      ["claude-managed", "mythos"],
      ["pi", "mythos"],
    ] as const;

    for (const [provider, model] of previousMythosKeys) {
      for (const [tokenClass, price] of Object.entries(previousMythosPrices)) {
        const row = await client.get<PricingRow>(
          `SELECT * FROM pricing
             WHERE provider = ? AND model = ? AND token_class = ? AND effective_from = 0`,
          [provider, model, tokenClass],
        );
        expect(row?.price_per_million_usd).toBe(price);
      }
    }

    for (const [provider, model] of currentShortnameKeys) {
      for (const [tokenClass, price] of Object.entries(currentShortnamePrices[model])) {
        const row = await client.get<PricingRow>(
          `SELECT * FROM pricing
             WHERE provider = ? AND model = ? AND token_class = ? AND effective_from = 0`,
          [provider, model, tokenClass],
        );
        expect(row?.price_per_million_usd).toBe(price);
      }
    }
  });

  test("models.dev seed includes Claude Sonnet 5 pricing rows", async () => {
    const client = getDbClient();
    const result = await seedPricingFromModelsDev({ quiet: true });
    expect(result.modelsdevFound).toBe(true);

    // Derive expected rates from the vendored snapshot instead of literals —
    // Anthropic reprices (sonnet-5 intro rate through 2026-08-31), and this
    // test pins faithful PROJECTION of the snapshot, not a rate freeze.
    // The `sonnet` shortname follows the current default, Sonnet 5.6.
    const seededKeys = [
      ["claude", "claude-sonnet-5", "claude-sonnet-5"],
      ["claude-managed", "claude-sonnet-5", "claude-sonnet-5"],
      ["claude", "sonnet", "claude-sonnet-5-6"],
      ["claude-managed", "sonnet", "claude-sonnet-5-6"],
      ["pi", "sonnet", "claude-sonnet-5-6"],
    ] as const;

    for (const [provider, model, sourceId] of seededKeys) {
      const cost = loadModelsDevCache()?.anthropic?.models?.[sourceId]?.cost;
      expect(cost?.input).toBeGreaterThan(0);
      const expectedPrices = {
        input: cost?.input,
        cached_input: cost?.cache_read,
        cache_write: cost?.cache_write,
        // Phase 3: Anthropic-billed rows derive the 1h class at 2x base input.
        cache_write_1h: (cost?.input ?? 0) * 2,
        output: cost?.output,
      } as const;
      for (const [tokenClass, price] of Object.entries(expectedPrices)) {
        const row = await client.get<PricingRow>(
          `SELECT * FROM pricing
             WHERE provider = ? AND model = ? AND token_class = ? AND effective_from = 0`,
          [provider, model, tokenClass],
        );
        expect(row?.price_per_million_usd).toBe(price as number);
      }
    }
  });
});
