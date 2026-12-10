// One isolated database per tear process, never the live DB: a temp SQLite file,
// or, when TEAR_PG_URL names a Postgres maintenance DB, a fresh scratch database.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, initDb } from "../../be/db";
import { startPostgres } from "../../be/db/runtime";

process.env.API_DRAIN_MAX_MS = "0";
let booted: Promise<void> | undefined;

export function bootDb(): Promise<void> {
  booted ??= (async () => {
    const dir = mkdtempSync(join(tmpdir(), "tear-swarm-"));
    process.env.SWARM_DATA_DIR = dir;
    const pg = process.env.TEAR_PG_URL;
    if (!pg) {
      delete process.env.DATABASE_URL;
      initDb(join(dir, "tear.sqlite"));
      return;
    }
    const name = `tear_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    const admin = new Bun.SQL(pg);
    try {
      await admin.unsafe(
        `CREATE DATABASE ${name} TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C'`,
      );
    } finally {
      await admin.close();
    }
    const url = new URL(pg);
    url.pathname = `/${name}`;
    process.env.DATABASE_URL = url.toString();
    await startPostgres();
  })();
  return booted;
}

/** Fresh worker agents per trial, so trials never share rows. */
export async function freshWorkers(n: number, maxTasks = 5): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const a = await createAgent({
      name: `tear-w${i}-${crypto.randomUUID().slice(0, 8)}`,
      isLead: false,
      status: "idle",
      maxTasks,
      capabilities: [],
    } as never);
    ids.push(a.id);
  }
  return ids;
}
