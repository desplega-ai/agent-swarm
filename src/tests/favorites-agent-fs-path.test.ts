import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { runMigrations } from "../be/migrations/runner";

const MIGRATIONS_DIR = join(import.meta.dir, "../be/migrations");

describe("migration 192 (existing DB)", () => {
  // In memory: the full migration chain on a file DB passed the 10 s test timeout on a loaded CI shard.
  test("keeps every favorite row and the indexes, and widens the CHECK", async () => {
    const db = new Database(":memory:");
    try {
      runMigrations(db);

      // Roll back to the pre-192 shape: re-run 116 on the empty table (it
      // rebuilds user_favorites with the old CHECK and the same indexes).
      db.exec(await Bun.file(join(MIGRATIONS_DIR, "116_favorite_principal_scope.sql")).text());
      db.run("DELETE FROM _migrations WHERE version = 192");
      expect(() =>
        db.run(
          "INSERT INTO user_favorites (favoriteScope, itemType, itemId) VALUES ('operator:x', 'agent-fs-path', 'o/d/a.md')",
        ),
      ).toThrow(/CHECK constraint failed/);

      db.run("INSERT INTO users (id, name) VALUES ('user-1', 'Pin User')");
      const insert = db.prepare(
        `INSERT INTO user_favorites
           (id, favoriteScope, userId, itemType, itemId, createdAt, lastUpdatedAt, created_by, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      // Page, workflow, and schedule favorites for a user scope and the
      // operator scope, with distinct timestamps and audit values per row.
      let n = 0;
      for (const [scope, userId] of [
        ["user:user-1", "user-1"],
        ["operator", null],
      ] as const) {
        for (const itemType of ["page", "workflow", "schedule"]) {
          n++;
          insert.run(
            `fav-${n}`,
            scope,
            userId,
            itemType,
            `${itemType}-${n}`,
            `2026-09-0${n}T00:00:00.000Z`,
            `2026-09-1${n}T00:00:00.000Z`,
            n % 2 ? "op:abc" : null,
            n % 3 ? userId : null,
          );
        }
      }
      const before = db.query("SELECT * FROM user_favorites ORDER BY id").all();
      expect(before).toHaveLength(6);

      runMigrations(db);

      expect(db.query("SELECT version FROM _migrations WHERE version = 192").get()).not.toBeNull();
      expect(db.query("SELECT * FROM user_favorites ORDER BY id").all()).toEqual(before);

      const indexes = db
        .query<{ name: string; unique: number }, []>("PRAGMA index_list(user_favorites)")
        .all();
      expect(indexes.map((index) => index.name)).toEqual(
        expect.arrayContaining([
          "idx_user_favorites_scope_type",
          "idx_user_favorites_user_type",
          "idx_user_favorites_item",
        ]),
      );
      // The UNIQUE (favoriteScope, itemType, itemId) constraint survives.
      const unique = indexes
        .filter((index) => index.unique === 1)
        .map((index) =>
          db
            .query<{ name: string }, []>(`PRAGMA index_info("${index.name}")`)
            .all()
            .map((column) => column.name),
        );
      expect(unique).toContainEqual(["favoriteScope", "itemType", "itemId"]);

      // The new type is accepted, an unknown type is still rejected.
      db.run(
        "INSERT INTO user_favorites (favoriteScope, itemType, itemId) VALUES ('operator', 'agent-fs-path', 'o/d/comb-qa/')",
      );
      expect(() =>
        db.run(
          "INSERT INTO user_favorites (favoriteScope, itemType, itemId) VALUES ('operator', 'bogus', 'x')",
        ),
      ).toThrow(/CHECK constraint failed/);

      // The user FK still cascades.
      db.run("DELETE FROM users WHERE id = 'user-1'");
      expect(db.query("SELECT id FROM user_favorites WHERE userId = 'user-1'").all()).toEqual([]);
    } finally {
      db.close();
    }
  });
});

describe("migration 301 (existing DB)", () => {
  test("keeps every favorite row and the indexes, and accepts the key type", async () => {
    const db = new Database(":memory:");
    try {
      runMigrations(db);

      // Roll back to the pre-283 shape: re-run 192 on the empty table.
      db.exec(await Bun.file(join(MIGRATIONS_DIR, "192_favorites_agent_fs_path.sql")).text());
      db.run("DELETE FROM _migrations WHERE version = 301");
      expect(() =>
        db.run(
          "INSERT INTO user_favorites (favoriteScope, itemType, itemId) VALUES ('operator', 'key', 'shared/x/')",
        ),
      ).toThrow(/CHECK constraint failed/);

      db.run("INSERT INTO users (id, name) VALUES ('user-1', 'Star User')");
      const insert = db.prepare(
        `INSERT INTO user_favorites
           (id, favoriteScope, userId, itemType, itemId, createdAt, lastUpdatedAt, created_by, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      let n = 0;
      for (const itemType of ["page", "workflow", "schedule", "agent-fs-path"]) {
        n++;
        insert.run(
          `fav-${n}`,
          n % 2 ? "user:user-1" : "operator",
          n % 2 ? "user-1" : null,
          itemType,
          `${itemType}-${n}`,
          `2026-10-0${n}T00:00:00.000Z`,
          `2026-10-1${n}T00:00:00.000Z`,
          "op:abc",
          null,
        );
      }
      const before = db.query("SELECT * FROM user_favorites ORDER BY id").all();
      expect(before).toHaveLength(4);

      runMigrations(db);

      expect(db.query("SELECT version FROM _migrations WHERE version = 301").get()).not.toBeNull();
      expect(db.query("SELECT * FROM user_favorites ORDER BY id").all()).toEqual(before);
      const indexes = db
        .query<{ name: string }, []>("PRAGMA index_list(user_favorites)")
        .all()
        .map((index) => index.name);
      expect(indexes).toEqual(
        expect.arrayContaining([
          "idx_user_favorites_scope_type",
          "idx_user_favorites_user_type",
          "idx_user_favorites_item",
        ]),
      );

      db.run(
        "INSERT INTO user_favorites (favoriteScope, itemType, itemId) VALUES ('operator', 'key', 'shared/x/')",
      );
      expect(() =>
        db.run(
          "INSERT INTO user_favorites (favoriteScope, itemType, itemId) VALUES ('operator', 'key', 'shared/x/')",
        ),
      ).toThrow(/UNIQUE constraint failed/);
      db.run("DELETE FROM users WHERE id = 'user-1'");
      expect(db.query("SELECT id FROM user_favorites WHERE userId = 'user-1'").all()).toEqual([]);
    } finally {
      db.close();
    }
  });
});
