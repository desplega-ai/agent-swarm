import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { runMigrations } from "../be/migrations/runner";

test("upgrading takes model group writes away from custom roles only", () => {
  using db = new Database(":memory:");
  runMigrations(db);
  db.run("DELETE FROM _migrations WHERE name = '418_custom_roles_drop_model_group_write'");

  db.run("INSERT INTO roles (id, name, isBuiltin, grantsAll) VALUES ('custom', 'ops', 0, 0)");
  db.run("INSERT INTO roles (id, name, isBuiltin, grantsAll) VALUES ('builtin', 'fixture', 1, 0)");
  for (const roleId of ["custom", "builtin"]) {
    for (const verb of ["models.groups.write", "heartbeat.trigger"]) {
      db.run("INSERT INTO role_permissions (roleId, verb) VALUES (?, ?)", [roleId, verb]);
    }
  }

  runMigrations(db);
  runMigrations(db);
  const verbs = (roleId: string) =>
    db
      .prepare<{ verb: string }, [string]>(
        "SELECT verb FROM role_permissions WHERE roleId = ? ORDER BY verb",
      )
      .all(roleId)
      .map(({ verb }) => verb);
  expect(verbs("custom")).toEqual(["heartbeat.trigger"]);
  expect(verbs("builtin")).toEqual(["heartbeat.trigger", "models.groups.write"]);
});
