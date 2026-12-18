import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { runMigrations } from "../be/migrations/runner";
import { applyUpTo } from "./migration-test-utils";

test("migration 457 leaves existing pools on the controller's default identity", async () => {
  const db = new Database(":memory:");
  try {
    await applyUpTo(db, 456);
    db.run(
      "INSERT INTO runtime_pools (id, name, kind, placements, image, env, lifecycle) VALUES ('pool', 'pool', 'k8s', '[\"c\"]', 'worker:test', '{}', 'idle')",
    );
    runMigrations(db);
    // NULL, not a default name: a non-null value would replace the controller's default on every runtime.
    expect(db.query("SELECT identity FROM runtime_pools").get()).toEqual({
      identity: null,
    });
  } finally {
    db.close();
  }
});
