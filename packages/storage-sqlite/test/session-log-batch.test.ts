import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type NewModelCatalogRow,
  type NewSessionLog,
  type PricingRowDb,
  SESSION_LOG_BATCH_ROWS,
  type Storage,
} from "@desplega/storage";
import { createBunSqliteClient, createSqliteStorage } from "../src";

// POST /api/session-logs wrote one INSERT per line (17 per request on average
// in production). insertLogs writes SESSION_LOG_BATCH_ROWS lines per statement.
// The models.dev refresh wrote one INSERT per catalog and pricing row (1,665
// writes for 151 models on Postgres); both writers now batch the same way.

const MIGRATIONS_DIR = join(import.meta.dir, "../../../src/be/migrations");

let db: Database;
let storage: Storage;
let statements: string[];

beforeEach(() => {
  db = new Database(":memory:");
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((name) => /^\d+_.*\.sql$/.test(name))
    .sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10));
  for (const file of files) db.exec(readFileSync(join(MIGRATIONS_DIR, file), "utf8"));
  statements = [];
  storage = createSqliteStorage(
    createBunSqliteClient(() => db, undefined, { onStatement: (sql) => statements.push(sql) }),
    { vectorSearch: false },
  );
});

afterEach(() => db.close());

const line = (i: number): NewSessionLog => ({
  id: `l${i}`,
  taskId: null,
  sessionId: "s1",
  iteration: 1,
  cli: "claude",
  content: `line ${i}`,
  lineNumber: i,
  reasoningChars: null,
  reasoningKind: null,
});

const count = (table: string) =>
  statements.filter((s) => new RegExp(`INSERT INTO ${table}\\b`).test(s)).length;
const inserts = () => count("session_logs");

test("insertLogs writes one statement per SESSION_LOG_BATCH_ROWS lines", async () => {
  await storage.repos.sessions.insertLogs([]);
  expect(inserts()).toBe(0);

  await storage.repos.sessions.insertLogs(Array.from({ length: 17 }, (_, i) => line(i)));
  expect(inserts()).toBe(1);

  statements = [];
  const many = Array.from({ length: SESSION_LOG_BATCH_ROWS * 2 + 1 }, (_, i) => line(100 + i));
  await storage.repos.sessions.insertLogs(many);
  expect(inserts()).toBe(3);
  expect(db.query("SELECT COUNT(*) AS n FROM session_logs").get()).toEqual({ n: 17 + many.length });
});

// Fixed inputs sized like a real refresh; a per-row writer issues one statement per row.
test("insertCatalogRows writes 151 models in at most 3 statements", async () => {
  const rows: NewModelCatalogRow[] = Array.from({ length: 151 }, (_, i) => ({
    provider: "openai",
    modelId: `m${i}`,
    name: null,
    family: null,
    releaseDate: null,
    contextWindow: null,
    maxOutput: null,
    reasoning: null,
    reasoningOptions: null,
    pricing: null,
    status: null,
    providerName: null,
    checkedAt: 1,
  }));
  await storage.repos.models.insertCatalogRows(rows);
  expect(count("model_catalog")).toBeLessThanOrEqual(3);
  expect(db.query("SELECT COUNT(*) AS n FROM model_catalog").get()).toEqual({ n: 151 });
});

test("insertPricingRows writes 302 rates in at most 4 statements", async () => {
  const before = (db.query("SELECT COUNT(*) AS n FROM pricing").get() as { n: number }).n;
  const rows: PricingRowDb[] = Array.from({ length: 302 }, (_, i) => ({
    provider: "codex",
    model: `m${i >> 1}`,
    token_class: i % 2 ? "output" : "input",
    effective_from: 1,
    price_per_million_usd: i,
    createdAt: 1,
    lastUpdatedAt: 1,
  }));
  await storage.repos.sessions.insertPricingRows(rows);
  expect(count("pricing")).toBeLessThanOrEqual(4);
  expect(db.query("SELECT COUNT(*) AS n FROM pricing").get()).toEqual({ n: before + 302 });
});
