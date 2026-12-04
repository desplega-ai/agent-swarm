import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAntigravityLoginArgs, runAntigravityLogin } from "../commands/antigravity-login";
import type { AntigravityOAuthCredentials } from "../providers/antigravity-oauth/types";

const tempDirs: string[] = [];

function makeTempDir(prefix = "antigravity-login-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sampleCreds(email = "taras@desplega.sh"): AntigravityOAuthCredentials {
  return {
    token: {
      access_token: "ya29.login-access-123",
      token_type: "Bearer",
      refresh_token: "1//login-refresh-456",
      expiry: new Date(Date.now() + 3_600_000).toISOString(),
    },
    auth_method: "consumer",
    id_token_email: email,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("parseAntigravityLoginArgs", () => {
  test("parses --api-url, --api-key, --slot, --remote, --from-file, and --help", () => {
    expect(
      parseAntigravityLoginArgs([
        "--api-url",
        "http://localhost:3013",
        "--api-key=secret-123",
        "--slot",
        "2",
        "--remote",
      ]),
    ).toEqual({
      apiUrl: "http://localhost:3013",
      apiKey: "secret-123",
      slot: 2,
      remote: true,
      showHelp: false,
    });

    expect(parseAntigravityLoginArgs(["--from-file", "/tmp/tok.json"])).toEqual({
      remote: false,
      fromFile: "/tmp/tok.json",
      showHelp: false,
    });

    expect(parseAntigravityLoginArgs(["--help"]).showHelp).toBe(true);
    expect(() => parseAntigravityLoginArgs(["--slot", "abc"])).toThrow("Invalid --slot");
    expect(() => parseAntigravityLoginArgs(["--unknown"])).toThrow("Unknown option");
  });
});

describe("runAntigravityLogin", () => {
  test("imports an on-disk token file with --from-file and stores it via the API", async () => {
    const dir = makeTempDir();
    const tokenFile = join(dir, "antigravity-oauth-token");
    const creds = sampleCreds("import@example.test");
    await Bun.write(tokenFile, JSON.stringify(creds));

    const stored: Array<{ apiUrl: string; apiKey: string; slot?: number; email?: string }> = [];
    const logs: string[] = [];
    let exitCode: number | null = null;

    await runAntigravityLogin(["--from-file", tokenFile, "--slot", "1"], {
      resolveConfig: async (args) => ({
        ...parseAntigravityLoginArgs(args),
        apiUrl: "http://127.0.0.1:3013",
        apiKey: "test-key",
      }),
      loadAllSlots: async () => [],
      store: async (apiUrl, apiKey, c, slot) => {
        stored.push({ apiUrl, apiKey, slot, email: c.id_token_email });
      },
      log: (msg) => logs.push(msg),
      error: (msg) => {
        throw new Error(`Unexpected error: ${msg}`);
      },
      exit: (code) => {
        exitCode = code;
      },
    });

    expect(exitCode).toBeNull();
    expect(stored).toEqual([
      {
        apiUrl: "http://127.0.0.1:3013",
        apiKey: "test-key",
        slot: 1,
        email: "import@example.test",
      },
    ]);
    expect(logs.some((l) => l.includes("slot 1"))).toBe(true);
  });

  test("runs remote OOB flow, prompts for code, and auto-assigns next free slot", async () => {
    const creds = sampleCreds("remote@example.test");
    const stored: Array<{ slot?: number; email?: string }> = [];
    const logs: string[] = [];

    await runAntigravityLogin(["--remote"], {
      resolveConfig: async (args) => ({
        ...parseAntigravityLoginArgs(args),
        apiUrl: "http://127.0.0.1:3013",
        apiKey: "test-key",
      }),
      loadAllSlots: async () => [{ slot: 0, creds: sampleCreds("existing@example.test") }],
      startOAuthSession: async () => ({
        authorizationUrl: "https://accounts.google.com/o/oauth2/auth?state=s1",
        complete: async (codeOrUrl: string) => {
          expect(codeOrUrl).toBe("4/pasted-code");
          return creds;
        },
        waitForCompletion: async () => creds,
        cancel: async () => {},
      }),
      promptCode: async () => "4/pasted-code",
      store: async (_apiUrl, _apiKey, c, slot) => {
        stored.push({ slot, email: c.id_token_email });
      },
      log: (msg) => logs.push(msg),
      error: (msg) => {
        throw new Error(`Unexpected error: ${msg}`);
      },
      exit: () => {
        throw new Error("Should not exit with error");
      },
    });

    expect(stored).toEqual([{ slot: 1, email: "remote@example.test" }]);
    expect(logs.some((l) => l.includes("slot 1"))).toBe(true);
  });
});
