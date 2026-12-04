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
      store: async (apiUrl, apiKey, c, slot) => {
        stored.push({ apiUrl, apiKey, slot, email: c.id_token_email });
        const resolved = slot ?? 0;
        return { slot: resolved, configKey: `antigravity_oauth_${resolved}`, duplicateSlots: [] };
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

  test("runs remote OOB flow, prompts for code, and delegates slot allocation to server", async () => {
    const creds = sampleCreds("remote@example.test");
    const stored: Array<{ slot?: number; email?: string }> = [];
    const logs: string[] = [];

    await runAntigravityLogin(["--remote"], {
      resolveConfig: async (args) => ({
        ...parseAntigravityLoginArgs(args),
        apiUrl: "http://127.0.0.1:3013",
        apiKey: "test-key",
      }),
      startOAuthSession: async () => ({
        authorizationUrl:
          "https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=s1",
        requiresCodePaste: true,
        complete: async (codeOrUrl: string) => {
          expect(codeOrUrl).toBe("4/pasted-code");
          return creds;
        },
        waitForCompletion: async () => {
          throw new Error("Should not call waitForCompletion in remote paste mode");
        },
        cancel: async () => {},
      }),
      promptCode: async () => "4/pasted-code",
      store: async (_apiUrl, _apiKey, c, slot) => {
        stored.push({ slot, email: c.id_token_email });
        return { slot: 1, configKey: "antigravity_oauth_1", duplicateSlots: [0] };
      },
      log: (msg) => logs.push(msg),
      error: (msg) => {
        throw new Error(`Unexpected error: ${msg}`);
      },
      exit: () => {
        throw new Error("Should not exit with error");
      },
    });

    // When --slot is omitted, slot is left undefined so the API allocates atomically.
    expect(stored).toEqual([{ slot: undefined, email: "remote@example.test" }]);
    expect(logs.some((l) => l.includes("already stored in slot(s) 0"))).toBe(true);
    expect(logs.some((l) => l.includes("slot 1"))).toBe(true);
  });

  test("default mode handles agy OOB paste prompt instead of hanging for a local callback", async () => {
    const creds = sampleCreds("linux-default@example.test");
    const openedUrls: string[] = [];
    let completedWith: string | null = null;

    await runAntigravityLogin([], {
      resolveConfig: async (args) => ({
        ...parseAntigravityLoginArgs(args),
        apiUrl: "http://127.0.0.1:3013",
        apiKey: "test-key",
      }),
      openUrl: (url) => openedUrls.push(url),
      startOAuthSession: async () => ({
        authorizationUrl:
          "https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=s2",
        requiresCodePaste: true,
        complete: async (codeOrUrl: string) => {
          completedWith = codeOrUrl;
          return creds;
        },
        waitForCompletion: async () => {
          throw new Error("Must not wait for loopback callback when agy expects a pasted code");
        },
        cancel: async () => {},
      }),
      promptCode: async () => "4/linux-pasted-code",
      store: async (_apiUrl, _apiKey, _c, slot) => {
        const resolved = slot ?? 0;
        return { slot: resolved, configKey: `antigravity_oauth_${resolved}`, duplicateSlots: [] };
      },
      log: () => {},
      error: (msg) => {
        throw new Error(`Unexpected error: ${msg}`);
      },
      exit: () => {
        throw new Error("Should not exit with error");
      },
    });

    expect(openedUrls).toHaveLength(1);
    expect(completedWith).toBe("4/linux-pasted-code");
  });

  test("default mode waits for loopback callback when redirect_uri is localhost", async () => {
    const creds = sampleCreds("loopback@example.test");
    let waited = false;

    await runAntigravityLogin([], {
      resolveConfig: async (args) => ({
        ...parseAntigravityLoginArgs(args),
        apiUrl: "http://127.0.0.1:3013",
        apiKey: "test-key",
      }),
      openUrl: () => {},
      startOAuthSession: async () => ({
        authorizationUrl:
          "https://accounts.google.com/o/oauth2/auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A9876%2Fcb&state=s3",
        requiresCodePaste: false,
        complete: async () => {
          throw new Error("Should not prompt for code when loopback callback is active");
        },
        waitForCompletion: async () => {
          waited = true;
          return creds;
        },
        cancel: async () => {},
      }),
      promptCode: async () => {
        throw new Error("Should not prompt for code when loopback callback is active");
      },
      store: async (_apiUrl, _apiKey, _c, slot) => {
        const resolved = slot ?? 0;
        return { slot: resolved, configKey: `antigravity_oauth_${resolved}`, duplicateSlots: [] };
      },
      log: () => {},
      error: (msg) => {
        throw new Error(`Unexpected error: ${msg}`);
      },
      exit: () => {
        throw new Error("Should not exit with error");
      },
    });

    expect(waited).toBe(true);
  });
});
