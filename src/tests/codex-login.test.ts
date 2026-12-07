import { afterEach, describe, expect, it, mock } from "bun:test";

import { resolveCodexLoginConfig, runCodexLogin } from "../commands/codex-login.js";
import type { CodexOAuthCredentials } from "../providers/codex-oauth/types.js";

describe("resolveCodexLoginConfig", () => {
  it("does not prompt when flags are provided", async () => {
    const promptText = mock(async () => {
      throw new Error("should not prompt for text");
    });
    const promptSecret = mock(async () => {
      throw new Error("should not prompt for secret");
    });

    const result = await resolveCodexLoginConfig(
      ["--api-url", "https://flag.example.com", "--api-key", "example-flag-secret"],
      {
        env: {
          MCP_BASE_URL: "https://env.example.com",
          API_KEY: "example-env-secret",
        },
        isInteractive: true,
        promptText,
        promptSecret,
      },
    );

    expect(result).toEqual({
      apiUrl: "https://flag.example.com",
      apiKey: "example-flag-secret",
    });
    expect(promptText).not.toHaveBeenCalled();
    expect(promptSecret).not.toHaveBeenCalled();
  });
});

describe("resolveCodexLoginConfig --slot", () => {
  it("passes slot from --slot flag through", async () => {
    const result = await resolveCodexLoginConfig(["--slot", "2"], {
      env: {},
      isInteractive: false,
      promptText: mock(async () => ""),
      promptSecret: mock(async () => ""),
    });

    expect(result.slot).toBe(2);
  });
});

describe("runCodexLogin", () => {
  it("uses explicit --slot when provided", async () => {
    let storedSlot: number | undefined;
    const store = mock(async (_apiUrl: string, _apiKey: string, _creds: unknown, slot?: number) => {
      storedSlot = slot;
    });

    await runCodexLogin([], {
      resolveConfig: async () => ({
        apiUrl: "http://localhost:3013",
        apiKey: "example-test-key",
        slot: 3,
      }),
      login: mock(async () => ({
        access: "at_test",
        refresh: "rt_test",
        expires: Date.now() + 3600000,
        accountId: "acc-test",
      })),
      store,
      loadAllSlots: mock(async () => []),
      clearAuthBench: mock(async () => false),
      readAuthFence: mock(async () => 0),
      log: () => {},
      error: () => {},
      exit: () => {},
    });

    expect(storedSlot).toBe(3);
  });

  it("auto-picks next free slot when --slot not provided", async () => {
    let storedSlot: number | undefined;
    const store = mock(async (_apiUrl: string, _apiKey: string, _creds: unknown, slot?: number) => {
      storedSlot = slot;
    });

    await runCodexLogin([], {
      resolveConfig: async () => ({
        apiUrl: "http://localhost:3013",
        apiKey: "example-test-key",
        slot: undefined,
      }),
      login: mock(async () => ({
        access: "at_test",
        refresh: "rt_test",
        expires: Date.now() + 3600000,
        accountId: "acc-test",
      })),
      store,
      // slots 0 and 1 already occupied — next free should be 2
      loadAllSlots: mock(async () => [
        { slot: 0, creds: { access: "", refresh: "", expires: 0, accountId: "" } },
        { slot: 1, creds: { access: "", refresh: "", expires: 0, accountId: "" } },
      ]),
      clearAuthBench: mock(async () => false),
      readAuthFence: mock(async () => 0),
      log: () => {},
      error: () => {},
      exit: () => {},
    });

    expect(storedSlot).toBe(2);
  });

  it("lifts the auth-failure bench on the re-logged key after storing", async () => {
    const calls: string[] = [];
    const store = mock(async () => {
      calls.push("store");
    });
    const clearAuthBench = mock(
      async (_apiUrl: string, _apiKey: string, keySuffix: string, slot: number, fence: number) => {
        calls.push(`clear:${keySuffix}@${slot} fence ${fence}`);
        return true;
      },
    );
    const readAuthFence = mock(async () => {
      calls.push("read-fence");
      return 7;
    });

    await runCodexLogin([], {
      resolveConfig: async () => ({
        apiUrl: "http://localhost:3013",
        apiKey: "example-test-key",
        slot: 2,
      }),
      login: mock(async () => ({
        access: "at_test",
        refresh: "rt_test",
        expires: Date.now() + 3600000,
        accountId: "acc-test-d3Ove",
      })),
      store,
      loadAllSlots: mock(async () => []),
      clearAuthBench,
      readAuthFence,
      log: () => {},
      error: () => {},
      exit: () => {},
    });

    // at_test has no chatgpt_user_id claim, so the suffix uses the accountId tail plus the slot.
    // The fence is read BEFORE the credential write, so failures on the fresh login survive.
    expect(calls).toEqual(["read-fence", "store", "clear:d3Ove-2@2 fence 7"]);
  });

  it("skips the unfenced clear when the fence cannot be read", async () => {
    const error = mock(() => {});
    const exit = mock(() => {});
    const store = mock(async () => {});
    const clearAuthBench = mock(async () => true);

    await runCodexLogin([], {
      resolveConfig: async () => ({
        apiUrl: "http://localhost:3013",
        apiKey: "example-test-key",
        slot: 2,
      }),
      login: mock(async () => ({
        access: "at_test",
        refresh: "rt_test",
        expires: Date.now() + 3600000,
        accountId: "acc-test-d3Ove",
      })),
      store,
      loadAllSlots: mock(async () => []),
      clearAuthBench,
      readAuthFence: mock(async () => {
        throw new Error("keys/available returned 503");
      }),
      log: () => {},
      error,
      exit,
    });

    expect(store).toHaveBeenCalled();
    expect(clearAuthBench).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("keys/available returned 503"));
    expect(exit).not.toHaveBeenCalled();
  });
});

describe("runCodexLogin duplicate accounts", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function credentials(userId: string | null, accountId = "team-account"): CodexOAuthCredentials {
    const payload = { "https://api.openai.com/auth": { chatgpt_user_id: userId } };
    return {
      access: `e30.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.fixture`,
      refresh: "fixture-refresh",
      expires: Date.now() + 3600000,
      accountId,
    };
  }

  const loginCredentials = credentials("user-a-shared");
  const sameUser = { slot: 0, creds: credentials("user-a-shared") };

  it.each([
    {
      name: "warns for an automatically selected slot",
      slot: undefined,
      existing: [sameUser],
      creds: loginCredentials,
      storedSlot: 1,
      warningSlots: [0],
    },
    {
      name: "does not warn when replacing the same slot",
      slot: 0,
      existing: [sameUser],
      creds: loginCredentials,
      storedSlot: 0,
      warningSlots: [],
    },
    {
      name: "does not confuse Team users with matching key suffixes",
      slot: 2,
      existing: [{ slot: 0, creds: credentials("user-b-shared") }],
      creds: loginCredentials,
      storedSlot: 2,
      warningSlots: [],
    },
    {
      name: "does not confuse the same user on different accounts",
      slot: 2,
      existing: [{ slot: 0, creds: credentials("user-a-shared", "other-account") }],
      creds: loginCredentials,
      storedSlot: 2,
      warningSlots: [],
    },
  ])("$name", async ({ slot, existing, creds, storedSlot, warningSlots }) => {
    const calls: string[] = [];
    const error = mock((_message: string) => calls.push("warning"));
    const exit = mock(() => {});
    const store = mock(async () => {
      calls.push("store");
    });

    await runCodexLogin([], {
      resolveConfig: async () => ({ apiUrl: "http://localhost:3013", apiKey: "fixture", slot }),
      login: async () => creds,
      loadAllSlots: async () => existing,
      store,
      readAuthFence: async () => 0,
      clearAuthBench: async () => false,
      log: () => {},
      error,
      exit,
    });

    expect(store).toHaveBeenCalledWith("http://localhost:3013", "fixture", creds, storedSlot);
    expect(exit).not.toHaveBeenCalled();
    if (warningSlots.length > 0) {
      expect(error).toHaveBeenCalledWith(
        `Warning: This ChatGPT user already has Codex credentials in slot(s) ${warningSlots.join(", ")}. ` +
          `This login will also be stored in slot ${storedSlot}. ` +
          `To replace existing credentials, re-run agent-swarm codex-login --slot ${warningSlots[0]}.`,
      );
      expect(calls).toEqual(["warning", "store"]);
      const warning = error.mock.calls[0]?.[0] ?? "";
      expect(warning).not.toContain(creds.access);
      expect(warning).not.toContain(creds.refresh);
    } else {
      expect(error).not.toHaveBeenCalled();
    }
  });

  it.each([
    "HTTP 503",
  ])("warns and stores credentials when the slot lookup fails with %s", async (failure) => {
    const fetchSlots = mock(async () => {
      if (failure === "network error") throw new Error("Network error");
      return new Response("Service unavailable", { status: 503 });
    });
    globalThis.fetch = fetchSlots;
    const calls: string[] = [];
    const error = mock((_message: string) => calls.push("warning"));
    const exit = mock(() => {});
    const store = mock(async () => {
      calls.push("store");
    });

    await runCodexLogin([], {
      resolveConfig: async () => ({ apiUrl: "http://localhost:3013", apiKey: "fixture", slot: 2 }),
      login: async () => loginCredentials,
      store,
      readAuthFence: async () => 0,
      clearAuthBench: async () => false,
      log: () => {},
      error,
      exit,
    });

    expect(error).toHaveBeenCalledWith(
      "Warning: Could not check existing Codex slots for duplicate accounts.",
    );
    expect(fetchSlots).toHaveBeenCalledWith(
      "http://localhost:3013/api/config/resolved?includeSecrets=true",
      { headers: { Authorization: "Bearer fixture" } },
    );
    expect(calls).toEqual(["warning", "store"]);
    expect(store).toHaveBeenCalledWith("http://localhost:3013", "fixture", loginCredentials, 2);
    expect(exit).not.toHaveBeenCalled();
  });
});
