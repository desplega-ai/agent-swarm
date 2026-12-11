import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { runMigrations } from "../be/migrations/runner";

async function applyUpTo(db: Database, last: number): Promise<void> {
  db.exec(
    "CREATE TABLE _migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL, checksum TEXT NOT NULL)",
  );
  for (const file of [...new Bun.Glob("*.sql").scanSync("src/be/migrations")]
    .sort()
    .filter((file) => Number(file.split("_")[0]) <= last)) {
    const sql = await Bun.file(`src/be/migrations/${file}`).text();
    db.transaction(() => {
      db.exec(sql);
      db.run("INSERT INTO _migrations VALUES (?, ?, ?, ?)", [
        Number(file.split("_")[0]),
        file.replace(".sql", ""),
        new Date().toISOString(),
        new Bun.CryptoHasher("sha256").update(sql).digest("hex"),
      ]);
    }).immediate();
  }
}

test("migration 444 leaves existing pools on the controller's default identity", async () => {
  const db = new Database(":memory:");
  try {
    await applyUpTo(db, 443);
    db.run(
      "INSERT INTO runtime_pools (id, name, kind, placements, image, env, lifecycle) VALUES ('pool', 'pool', 'k8s', '[\"c\"]', 'worker:test', '{}', 'idle')",
    );
    runMigrations(db);
    // NULL, not a default name: a non-null value would replace the controller's default on every runtime.
    expect(db.query("SELECT identity FROM runtime_pools").get()).toEqual({
      identity: null,
    });
    db.run("UPDATE runtime_pools SET identity = 'pool-sa'");
    expect(db.query("SELECT identity FROM runtime_pools").get()).toEqual({
      identity: "pool-sa",
    });
  } finally {
    db.close();
  }
});
