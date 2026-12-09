import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { judge, parseAllowlist, type TestChange } from "../../scripts/check-unit-test-allowlist";
import { CHILD_PROCESS_TEST_BUDGET_MS, runChild } from "./test-proc";

const allowlist = parseAllowlist(
  [
    "# comment",
    "src/providers/  # harness adapters, worker runtime",
    "src/claude.ts  # Claude CLI launcher, worker runtime",
    "src/tests/legacy-api.test.ts  # escape hatch: a race no scenario can force",
  ].join("\n"),
);

const files: Record<string, string> = {
  "src/tests/helper.ts": 'import { getDb } from "../be/db";\nexport const db = getDb;\n',
};
const read = (path: string) => files[path];

const apiTest = 'import { test } from "bun:test";\nimport { createTask } from "../be/db";\n';
const workerTest =
  'import { test } from "bun:test";\nimport { adapter } from "../providers/claude-adapter";\nimport { run } from "@/claude";\n';

function run(change: TestChange) {
  return judge([change], allowlist, read);
}

describe("rule 1: no new unit tests", () => {
  test("rejects a new test file that imports API code", () => {
    const violations = run({
      path: "src/tests/new-api.test.ts",
      head: `${apiTest}test("a", () => {});\n`,
    });
    expect(violations).toHaveLength(1);
    expect(violations[0]?.reason).toContain("new test file");
    expect(violations[0]?.reason).toContain("src/be/db");
  });

  test("accepts a new test file that imports only allowlisted code", () => {
    expect(
      run({ path: "src/tests/new-worker.test.ts", head: `${workerTest}test("a", () => {});\n` }),
    ).toEqual([]);
  });
});

describe("rule 1 CLI against a git diff", () => {
  const checker = join(import.meta.dir, "../../scripts/check-unit-test-allowlist.ts");
  let repo = "";
  let base = "";

  const git = async (...args: string[]) => {
    const result = await runChild(
      ["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
      { cwd: repo },
    );
    expect(result.exitCode).toBe(0);
    return result.stdout.trim();
  };
  const put = async (path: string, text: string) => {
    await mkdir(dirname(join(repo, path)), { recursive: true });
    await writeFile(join(repo, path), text);
  };
  const check = () => runChild(["bun", checker, "--base", base], { cwd: repo });

  beforeAll(async () => {
    repo = await mkdtemp(join(tmpdir(), "rule1-cli-"));
    await git("init", "-q");
    await put("scripts/unit-test-allowlist.txt", "src/providers/  # harness adapters\n");
    await put("src/be/db.ts", "export const getDb = () => 1;\n");
    await put("src/tests/notes.ts", `${apiTest}test("parked", () => {});\n`);
    await git("add", "-A");
    await git("commit", "-q", "-m", "base");
    base = await git("rev-parse", "HEAD");
  });
  afterAll(() => rm(repo, { recursive: true, force: true }));

  test(
    "fails a new .spec.ts that imports API code",
    async () => {
      await put("src/tests/foo.spec.ts", `${apiTest}test("a", () => {});\n`);
      const result = await check();
      await rm(join(repo, "src/tests/foo.spec.ts"));
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("src/tests/foo.spec.ts: new test file");
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );
});
