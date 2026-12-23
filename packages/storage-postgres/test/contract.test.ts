import { afterAll, beforeAll } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Storage } from "@desplega/storage";
import { runStorageContract } from "../../storage/test/contract";
import {
  type ColumnClassification,
  createPostgresClient,
  createPostgresStorage,
  loadTimestampFormats,
  type PostgresClient,
  runPostgresMigrations,
} from "../src";
import { createScratchDatabase, postgresTestUrl, type ScratchDatabase } from "./scratch";

// The repository contract suite on Postgres (check 18). One template database
// holds the baseline; each test gets a fresh copy of it.

const CHAIN_DIR = join(import.meta.dir, "..", "..", "..", "src", "be", "migrations", "postgres");
const CLASSIFICATION = JSON.parse(
  readFileSync(join(CHAIN_DIR, "column-types.json"), "utf8"),
) as ColumnClassification;
const quiet = { log: () => {}, warn: () => {} };

let template: ScratchDatabase;
let admin: Bun.SQL;
/** Keyed by table OID, which a copy of the template keeps. */
let timestampFormats: Awaited<ReturnType<typeof loadTimestampFormats>>;
const open = new Map<Storage, { client: PostgresClient; name: string }>();
/** The copy for the next test, made while the current one runs: CREATE DATABASE takes 0.1 s. */
let next: Promise<string>;
const drops: Promise<unknown>[] = [];

beforeAll(async () => {
  template = await createScratchDatabase("ctpl");
  const client = createPostgresClient(template.url, { max: 1 });
  try {
    await runPostgresMigrations(client, { migrationsDir: CHAIN_DIR, ...quiet });
    timestampFormats = await loadTimestampFormats(client, CLASSIFICATION);
  } finally {
    await client.close();
  }
  admin = new Bun.SQL(postgresTestUrl());
  next = copyTemplate();
});

afterAll(async () => {
  await next;
  await Promise.all(drops);
  await admin.unsafe(`DROP DATABASE IF EXISTS ${await next} WITH (FORCE)`);
  await admin.close();
  await template?.drop();
});

let counter = 0;

async function copyTemplate(): Promise<string> {
  const name = `${template.name}_t${++counter}`;
  await admin.unsafe(`CREATE DATABASE ${name} TEMPLATE ${template.name} STRATEGY file_copy`);
  return name;
}

runStorageContract({
  name: "postgres",
  async fresh() {
    const name = await next;
    next = copyTemplate();
    const url = new URL(template.url);
    url.pathname = `/${name}`;
    const client = createPostgresClient(url.toString(), { max: 4, timestampFormats });
    const storage = createPostgresStorage(client, { vectorSearch: true, dbQuery: false });
    open.set(storage, { client, name });
    return storage;
  },
  async release(storage) {
    const entry = open.get(storage);
    if (!entry) return;
    open.delete(storage);
    await entry.client.close();
    drops.push(admin.unsafe(`DROP DATABASE IF EXISTS ${entry.name} WITH (FORCE)`).execute());
  },
  async prepareMemorySearch() {
    // Migration 369 holds the full-text index and memory_vec (no fixed dimension).
  },
});
