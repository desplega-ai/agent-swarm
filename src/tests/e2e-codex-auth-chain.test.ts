import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadCodexAuthChain,
  openCodexAuth,
  persistCodexAuthChain,
  saveCodexAuthChain,
  sealCodexAuth,
  usableCodexAuth,
} from "../../scripts/e2e/codex-auth-chain";

const SEED = JSON.stringify({
  access: "a",
  refresh: "seed-refresh",
  expires: 1,
  accountId: "acct",
});
const EXP = 1_800_000_000;

function jwt(exp: number): string {
  const payload = Buffer.from(JSON.stringify({ exp })).toString("base64url");
  return `eyJhbGciOiJub25lIn0.${payload}.sig`;
}

function authJson(refresh: string, exp = EXP): string {
  return JSON.stringify({
    auth_mode: "chatgpt",
    tokens: { access_token: jwt(exp), refresh_token: refresh, account_id: "acct" },
  });
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "codex-auth-chain-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("codex auth chain", () => {
  test("seals without leaking tokens and opens only under the same seed", async () => {
    const auth = authJson("rotated-refresh");
    const sealed = await sealCodexAuth(auth, SEED);
    expect(sealed).not.toContain("rotated-refresh");
    expect(sealed).not.toContain(jwt(EXP));
    expect(await openCodexAuth(sealed, SEED)).toBe(auth);
    expect(await openCodexAuth(sealed, `${SEED} `)).toBeUndefined();
  });

  test("never replaces a working chain with a blanked refresh token", async () => {
    const statePath = join(dir, "state.sealed");
    const authPath = join(dir, "auth.json");
    await Bun.write(authPath, authJson("r2"));
    await saveCodexAuthChain(statePath, SEED, authPath, authJson("r1"));

    await Bun.write(authPath, authJson(""));
    expect(usableCodexAuth(authJson(""))).toBe(false);
    expect(await saveCodexAuthChain(statePath, SEED, authPath, authJson("r2"))).toBe("skipped");
    expect(await loadCodexAuthChain(statePath, SEED)).toBe(authJson("r2"));
  });

  test("persist returns why a chain was lost, without auth contents", async () => {
    const authPath = join(dir, "auth.json");
    const lines: { level: string; message: string }[] = [];
    const log = {
      info: (message: string) => lines.push({ level: "info", message }),
      warn: (message: string) => lines.push({ level: "warn", message }),
    };
    await Bun.write(authPath, authJson("secret-r2"));
    expect(
      await persistCodexAuthChain(join(dir, "s"), SEED, authPath, async () => authJson("r1"), log),
    ).toBeUndefined();
    expect(lines.pop()).toEqual({ level: "info", message: "codex auth chain persisted (rotated)" });

    const lost = [
      // The state path is a directory, so the save fails after the CLI rotated the token.
      await persistCodexAuthChain(dir, SEED, authPath, async () => authJson("r1"), log),
      // A parse error message can quote the secret; only the error kind may reach the log.
      await persistCodexAuthChain(
        join(dir, "s"),
        SEED,
        authPath,
        async () => {
          throw new SyntaxError('JSON Parse error: Unexpected identifier "secret-seed"');
        },
        log,
      ),
      await persistCodexAuthChain(
        join(dir, "s"),
        SEED,
        join(dir, "missing.json"),
        async () => "",
        log,
      ),
    ];
    expect(lost.every((reason) => reason?.startsWith("codex auth chain not persisted: "))).toBe(
      true,
    );
    expect(lost[1]).toBe("codex auth chain not persisted: SyntaxError");
    expect(lost[2]).toContain("missing or has no usable tokens");
    expect(lines).toEqual(lost.map((reason) => ({ level: "warn", message: `WARN ${reason}` })));
    expect(lines.map((line) => line.message).join("\n")).not.toContain("secret");

    lines.length = 0;
    expect(await persistCodexAuthChain(undefined, SEED, authPath, async () => "", log)).toBe(
      undefined,
    );
    await persistCodexAuthChain(join(dir, "s"), undefined, authPath, async () => "", log);
    expect(lines).toEqual([]);
  });
});

describe("nightly workflow codex chain", () => {
  type Step = {
    name?: string;
    id?: string;
    if?: string;
    uses?: string;
    with?: Record<string, unknown>;
    env?: Record<string, string>;
    run?: string;
  };
  const steps = async () => {
    const workflow = Bun.YAML.parse(
      await Bun.file(join(import.meta.dir, "../../.github/workflows/nightly-e2e.yml")).text(),
    ) as { jobs: { harness: { steps: Step[] } } };
    return workflow.jobs.harness.steps;
  };
  const byName = (all: Step[], name: string) => {
    const step = all.find((candidate) => candidate.name === name);
    expect(step).toBeDefined();
    return step!;
  };

  test("the codex leg and its secret stay on main", async () => {
    const all = await steps();
    const run = byName(all, "Run harness leg");
    expect(run.if).toBe("matrix.provider != 'codex' || github.ref == 'refs/heads/main'");
    for (const step of all.filter((candidate) => candidate.env?.CODEX_OAUTH !== undefined)) {
      expect(step.env?.CODEX_OAUTH).toContain(
        "github.ref == 'refs/heads/main' && secrets.E2E_CODEX_OAUTH",
      );
    }
  });
});
