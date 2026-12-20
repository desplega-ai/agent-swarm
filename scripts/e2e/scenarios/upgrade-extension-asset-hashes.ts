import { editDbFixture, loadDbFixture, sql } from "../db";
import { asRecords, expect, expectStatus } from "../http";
import type { Scenario } from "../run";

/**
 * A failed boot conversion of extension asset hashes does not stop the API. The fixture
 * holds an extension asset row whose state no release writes, so the conversion fails.
 * The API still starts and serves the extension. The conversion changed nothing: the row
 * keeps its hash and state, and the marker is absent, so the next boot tries again.
 */
export const upgradeExtensionAssetHashes: Scenario = {
  name: "upgrade-extension-asset-hashes",
  order: 9_159,
  async run(ctx) {
    const now = "2026-12-18T00:00:00.000Z";
    const { fixture } = editDbFixture(
      await loadDbFixture("base-db"),
      "ext-asset-hash-failure",
      (db) => {
        db.run(
          `INSERT INTO extensions (id, name, description, runtime, manifestJson, contentHash, version, activeVersion, enabled, priority, configJson, status, consecutiveFailures, createdAt, updatedAt)
           VALUES ('e2e-hash-fail', 'e2e-hash-fail', 'Conversion failure probe', 'api', '{}', 'h', 1, 1, 0, 100, '{}', 'disabled', 0, ?, ?)`,
          [now, now],
        );
        db.run(
          `INSERT INTO extension_assets (id, extensionId, kind, assetId, name, seededHash, state, createdAt, updatedAt)
           VALUES ('e2e-hash-fail-row', 'e2e-hash-fail', 'schedule', 'missing', 'e2e-hash-fail-daily', 'legacy-hash', 'unknown', ?, ?)`,
          [now, now],
        );
      },
      { migrate: true },
    );

    const fixtureSut = await ctx.startFixtureSut(fixture);
    try {
      const listed = await fixtureSut.api("GET", "/api/extensions");
      expectStatus(listed, [200], "the API starts after a failed conversion");
      expect(
        asRecords(listed.json, "extensions").some((row) => row.id === "e2e-hash-fail"),
        "the API does not list the fixture extension",
      );
      const row = fixtureSut.db.get<{ seededHash: string; state: string }>(
        sql`SELECT "seededHash", state FROM extension_assets WHERE id = 'e2e-hash-fail-row'`,
      );
      expect(
        row?.seededHash === "legacy-hash" && row.state === "unknown",
        `the failed conversion changed the row: ${JSON.stringify(row)}`,
      );
      const marker = fixtureSut.db.get<{ seededHash: string }>(
        sql`SELECT "seededHash" FROM seed_state WHERE kind = 'maintenance' AND key = 'extension-asset-hash-v2'`,
      );
      expect(!marker, `the failed conversion set the marker: ${JSON.stringify(marker)}`);
    } finally {
      await fixtureSut.stop();
    }
  },
};
