/**
 * Builds or reuses the pre-migrated SQLite template cache once before a local
 * multi-file `bun test` run and prints its path to stdout. Workers that read
 * AGENT_SWARM_TEST_TEMPLATE_PATH skip re-hashing 280+ migration files and
 * importing seed-prompt-templates in every isolated process.
 */
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, getDb, initDb } from "../src/be/db";
import "../src/be/seed-prompt-templates";
import { getAllTemplateDefinitions } from "../src/prompts/registry";

if (process.env.AGENT_SWARM_TEST_TEMPLATE_CACHE === "0") {
  process.exit(0);
}

if (process.platform === "darwin") {
  for (const candidate of [
    "/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib",
    "/usr/local/opt/sqlite/lib/libsqlite3.dylib",
  ]) {
    if (existsSync(candidate)) {
      try {
        Database.setCustomSQLite(candidate);
      } catch {
        // Already loaded or unavailable.
      }
      break;
    }
  }
}

process.env.SECRETS_ENCRYPTION_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

const testsDir = join(import.meta.dir, "../src/tests");
const hash = createHash("sha256");
hash.update(`bun:${Bun.version}\n`);
const inputs = [
  join(testsDir, "preload.ts"),
  join(testsDir, "../be/db.ts"),
  join(testsDir, "../be/db/runtime.ts"),
  join(testsDir, "../be/seed-prompt-templates.ts"),
];
const migrationsDir = join(testsDir, "../be/migrations");
for (const name of readdirSync(migrationsDir)
  .filter((f) => f.endsWith(".sql"))
  .sort()) {
  inputs.push(join(migrationsDir, name));
}
for (const file of inputs) {
  hash.update(`${file}\n`);
  hash.update(readFileSync(file));
  hash.update("\n");
}
hash.update(JSON.stringify(getAllTemplateDefinitions()));
const key = hash.digest("hex").slice(0, 32);

const cacheDir = join(tmpdir(), "agent-swarm-test-template");
const cachePath = join(cacheDir, `${key}.sqlite`);

if (!existsSync(cachePath)) {
  // Silence initDb console noise so stdout carries only the cache path.
  const origLog = console.log;
  const origWarn = console.warn;
  console.log = () => {};
  console.warn = () => {};
  try {
    initDb(":memory:");
    const template = getDb().serialize();
    closeDb();
    mkdirSync(cacheDir, { recursive: true });
    const tmpPath = join(cacheDir, `${key}.${process.pid}.tmp`);
    writeFileSync(tmpPath, template);
    renameSync(tmpPath, cachePath);
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const name of readdirSync(cacheDir)) {
      const entry = join(cacheDir, name);
      if (entry === cachePath) continue;
      try {
        if (statSync(entry).mtimeMs < cutoff) unlinkSync(entry);
      } catch {}
    }
  } finally {
    console.log = origLog;
    console.warn = origWarn;
  }
}

process.stdout.write(cachePath);
