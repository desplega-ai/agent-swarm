import type { Database } from "bun:sqlite";

/** Applies the SQLite migrations numbered up to `last`, recording each as the runner does. */
export async function applyUpTo(db: Database, last: number): Promise<void> {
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
