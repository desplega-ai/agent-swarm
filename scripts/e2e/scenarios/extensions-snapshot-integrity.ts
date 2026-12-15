import { sql } from "../db";
import { asRecord, asRecords, asString, expect, expectStatus } from "../http";
import type { Scenario } from "../run";

/** Damage only the private, stopped database. Exercise the normal boot and operator read paths. */
export const extensionsSnapshotIntegrity: Scenario = {
  name: "extensions-snapshot-integrity",
  order: 174.5,
  async run(ctx) {
    const fixture = await ctx.startFixtureSut("base-db", ctx.llm.env);
    try {
      async function enable(template: string) {
        const installed = await fixture.api("POST", "/api/extensions/install", {
          body: { template },
        });
        expectStatus(installed, [200], `install ${template}`);
        const id = asString(asRecord(asRecord(installed.json).extension).id, template);
        expectStatus(
          await fixture.api("POST", `/api/extensions/${id}/enable`),
          [200],
          `enable ${template}`,
        );
        return id;
      }

      const damaged = await enable("require-ticket-ref");
      const mismatched = await enable("sql-admin-only");
      const missing = await enable("require-verification-note");
      const healthy = await enable("worker-profiles");
      await fixture.restart({
        offline: [
          sql`UPDATE extension_versions SET "filesJson" = '{"hooks.ts":"throw new Error(123)"}' WHERE "extensionId" = ${damaged}`,
          sql`UPDATE extension_permissions SET "contentHash" = 'different-version' WHERE "extensionId" = ${mismatched} AND operation = 'db-query'`,
          sql`DELETE FROM extension_versions WHERE "extensionId" = ${missing}`,
        ],
      });

      for (const [id, reason] of [
        [damaged, "snapshot digest"],
        [mismatched, "permission pins"],
        [missing, "version 1 was not found"],
      ] as const) {
        const response = await fixture.api("GET", `/api/extensions/${id}`);
        expectStatus(response, [200], "read unavailable installation");
        const detail = asRecord(response.json);
        const record = asRecord(detail.extension);
        expect(
          record.status === "error" && String(record.lastError).includes(reason),
          `missing load error for ${reason}`,
        );
        for (const operations of [detail.operations, detail.activeOperations]) {
          expect(
            Array.isArray(operations) && operations.length === 0,
            `unexpected grants for ${reason}`,
          );
        }
        const history = await fixture.api("GET", `/api/extensions/${id}/runs`);
        expectStatus(history, [200], "read load history");
        expect(
          asRecords(history.json, "runs").some(
            (run) =>
              run.action === "load-error" &&
              run.version === 1 &&
              String(run.message).includes(reason),
          ),
          `missing load history for ${reason}`,
        );
      }
      const control = await fixture.api("GET", `/api/extensions/${healthy}`);
      expectStatus(control, [200], "read healthy installation");
      const detail = asRecord(control.json);
      expect(
        asRecord(detail.extension).status === "enabled" &&
          Array.isArray(detail.activeOperations) &&
          detail.activeOperations.includes("kv-get"),
        "unrelated installation lost its active permissions",
      );
    } finally {
      await fixture.stop();
    }
  },
};
