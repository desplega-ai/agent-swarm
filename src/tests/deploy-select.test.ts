/**
 * Regression test for scripts/deploy-select.ts, the selection step of
 * .github/workflows/deploy.yml: deploy the newest main commit with api and
 * worker images, and skip only when the last deploy of that commit succeeded.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type Digests, selectDeploy } from "../../scripts/deploy-select";
import { CHILD_PROCESS_TEST_BUDGET_MS, expectChildOk, runChild } from "./test-proc";

const sha = (c: string) => c.repeat(40);
const [A, B, C, D] = ["a", "b", "c", "d"].map(sha) as [string, string, string, string];
const digests = (c: string): Digests => ({
  api: `sha256:${c}1`,
  worker: `sha256:${c}2`,
});

/**
 * Main is D (newest) -> A; `built` lists the commits whose api and worker images exist.
 * `promotedSha` (`:prod`) differs from `deployedSha` only after a failed deploy.
 */
function run(
  built: string[],
  deployedSha: string | null,
  requestedSha?: string,
  promotedSha = deployedSha,
) {
  const resolved: string[] = [];
  const selection = selectDeploy({
    commits: [D, C, B, A],
    promotedSha,
    deployedSha,
    requestedSha,
    resolve: async (s) => {
      resolved.push(s);
      return built.includes(s) ? digests(s[0] as string) : null;
    },
  });
  return { selection, resolved };
}

describe("deploy selection (scripts/deploy-select.ts)", () => {
  test("main moved: deploys the newest built commit with its pinned digests", async () => {
    const { selection } = run([D, B], B);
    expect(await selection).toEqual({ action: "deploy", sha: D, digests: digests("d") });
  });

  test("main unchanged: skips when the newest built commit is already deployed", async () => {
    const { selection, resolved } = run([D, C], D);
    expect((await selection).action).toBe("skip");
    expect(resolved).toEqual([]);
  });

  test("newest commit without images falls back to an older built one", async () => {
    const { selection } = run([B, A], A);
    expect(await selection).toEqual({ action: "deploy", sha: B, digests: digests("b") });
  });

  test("only unbuilt commits since the deploy: skips without walking past it", async () => {
    const { selection, resolved } = run([A], B);
    expect((await selection).action).toBe("skip");
    expect(resolved).toEqual([D, C]);
  });

  test("failed rollback: the next run moves :prod back to the newest commit", async () => {
    const { selection } = run([D, B], D, undefined, B);
    expect(await selection).toEqual({ action: "deploy", sha: D, digests: digests("d") });
  });

  test("requested SHA deploys that commit, even an older one", async () => {
    const { selection } = run([D, B], D, B);
    expect(await selection).toEqual({ action: "deploy", sha: B, digests: digests("b") });
  });

  test("requested SHA without images or off main fails", async () => {
    await expect(run([D], A, C).selection).rejects.toThrow("missing an api or worker image");
    await expect(run([D], A, sha("e")).selection).rejects.toThrow("is not on main");
  });

  test(
    "the script redeploys a promoted commit until its deploy succeeded",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "deploy-select-"));
      try {
        const env = {
          PATH: `${dir}:${process.env.PATH}`,
          HOME: dir,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_AUTHOR_NAME: "test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "test",
          GIT_COMMITTER_EMAIL: "test@example.com",
          API_IMAGE: "api",
          WORKER_IMAGE: "worker",
          GITHUB_OUTPUT: join(dir, "out"),
        };
        const sh = async (cmd: string[], extra = {}) =>
          expectChildOk(
            await runChild(cmd, { cwd: dir, env: { ...env, ...extra } }),
            cmd.join(" "),
          ).stdout.trim();

        writeFileSync(join(dir, "package.json"), '{"version":"1.0.0"}');
        await sh(["git", "init", "-q", "-b", "main"]);
        await sh(["git", "remote", "add", "origin", dir]);
        await sh(["git", "add", "package.json"]);
        await sh(["git", "commit", "-q", "-m", "previous deploy"]);
        const previous = await sh(["git", "rev-parse", "HEAD"]);
        await sh(["git", "commit", "-q", "--allow-empty", "-m", "newest"]);
        const newest = await sh(["git", "rev-parse", "HEAD"]);

        // Registry stub: every sha- tag exists, the prod tags carry a revision label.
        writeFileSync(
          join(dir, "docker"),
          `#!/bin/sh
case "$4" in
  api:prod) rev=$PROMOTED ;;
  api:prod-deployed) rev=$DEPLOYED ;;
  *) echo '{"digest":"sha256:${"0".repeat(64)}"}'; exit ;;
esac
echo "{\\"config\\":{\\"Labels\\":{\\"org.opencontainers.image.revision\\":\\"$rev\\"}}}"
`,
          { mode: 0o755 },
        );
        const select = async (deployed: string, requested = "") => {
          writeFileSync(env.GITHUB_OUTPUT, "");
          const script = resolve(import.meta.dir, "../../scripts/deploy-select.ts");
          await sh([process.execPath, script, requested], { PROMOTED: newest, DEPLOYED: deployed });
          return readFileSync(env.GITHUB_OUTPUT, "utf8").split("\n");
        };

        for (const requested of ["", newest]) {
          expect(await select(previous, requested)).toEqual(
            expect.arrayContaining(["action=deploy", `prev_sha=${previous}`, `sha=${newest}`]),
          );
          expect(await select(newest, requested)).toContain("action=skip");
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );
});
