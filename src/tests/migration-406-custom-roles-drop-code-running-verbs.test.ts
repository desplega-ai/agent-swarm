import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { runMigrations } from "../be/migrations/runner";

const DROPPED = ["repo.exec-config.write", "extension.write", "extension.activate"];

test("upgrading takes the code-running verbs away from custom roles only", () => {
  using db = new Database(":memory:");
  runMigrations(db);
  db.run("DELETE FROM _migrations WHERE name = '406_custom_roles_drop_code_running_verbs'");

  db.run("INSERT INTO roles (id, name, isBuiltin, grantsAll) VALUES ('custom', 'ops', 0, 0)");
  db.run("INSERT INTO roles (id, name, isBuiltin, grantsAll) VALUES ('builtin', 'fixture', 1, 0)");
  for (const roleId of ["custom", "builtin"]) {
    for (const verb of [...DROPPED, "repo.merge-policy.write"]) {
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
  expect(verbs("custom")).toEqual(["repo.merge-policy.write"]);
  expect(verbs("builtin")).toEqual([...DROPPED, "repo.merge-policy.write"].sort());
});
