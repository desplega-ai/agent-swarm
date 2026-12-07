import { describe, expect, test } from "bun:test";
import {
  type ResolveCredentialOptions,
  resolveCredential,
  resolveCredentials,
} from "../../utils/internal-ai/credentials.js";

/**
 * Helper: build a minimal `ResolveCredentialOptions` with injectable hooks so
 * tests never touch the real network / config store / process.env.
 */
function makeOpts(
  overrides: Partial<ResolveCredentialOptions> & { env?: NodeJS.ProcessEnv } = {},
): ResolveCredentialOptions {
  return {
    env: overrides.env ?? {},
    _getEnvApiKey: overrides._getEnvApiKey ?? (() => undefined),
    _getValidCodexOAuth: overrides._getValidCodexOAuth ?? (async () => null),
    _getOAuthApiKey: overrides._getOAuthApiKey ?? (async () => null),
    _persistCodexOAuth: overrides._persistCodexOAuth ?? (async () => undefined),
    apiUrl: overrides.apiUrl,
    apiKey: overrides.apiKey,
    callerTag: overrides.callerTag ?? "test",
  };
}

describe("resolveCredential", () => {
  for (const [keyVar, kind] of [
    ["OPENROUTER_API_KEY", "openrouter"],
    ["ANTHROPIC_API_KEY", "anthropic"],
    ["OPENAI_API_KEY", "openai"],
  ] as const) {
    for (const source of ["env", "fallback"] as const) {
      test(`${keyVar} selects one pool member from ${source}`, async () => {
        const pool = "example-first, example-second";
        const cred = await resolveCredential(
          makeOpts({
            env: source === "env" ? { [keyVar]: pool } : {},
            _getEnvApiKey: (provider) =>
              source === "fallback" && provider === kind ? pool : undefined,
          }),
        );
        expect(cred?.kind).toBe(kind);
        expect(
          cred && "apiKey" in cred && ["example-first", "example-second"].includes(cred.apiKey),
        ).toBe(true);
      });
    }
  }

  test("codex OAuth (when apiUrl+apiKey provided)", async () => {
    const cred = await resolveCredential(
      makeOpts({
        env: {},
        apiUrl: "http://localhost:3013",
        apiKey: "example-test-api-key",
        _getValidCodexOAuth: async () => ({
          access: "at_codex",
          refresh: "rt_codex",
          expires: Date.now() + 3600_000,
          accountId: "acc-1",
        }),
        _getOAuthApiKey: async () => ({
          newCredentials: {
            access: "at_codex_refreshed",
            refresh: "rt_codex_refreshed",
            expires: Date.now() + 3600_000,
          },
          apiKey: "example-codex-api-key-derived",
        }),
      }),
    );
    expect(cred?.kind).toBe("openai-codex");
    if (cred?.kind === "openai-codex") {
      expect(cred.apiKey).toBe("example-codex-api-key-derived");
      expect(cred.modelDefault).toBe("openai-codex/gpt-6-luna");
    }
  });

  test("codex OAuth resolves through pi-ai's provider-owned auth runtime", async () => {
    const cred = await resolveCredential({
      env: {},
      apiUrl: "http://localhost:3013",
      apiKey: "example-test-api-key",
      _getEnvApiKey: () => undefined,
      _getValidCodexOAuth: async () => ({
        access: "example-at_provider_runtime",
        refresh: "rt_provider_runtime",
        expires: Date.now() + 3600_000,
        accountId: "acc-runtime",
      }),
      _persistCodexOAuth: async () => undefined,
    });

    expect(cred).toEqual({
      kind: "openai-codex",
      apiKey: "example-at_provider_runtime",
      modelDefault: "openai-codex/gpt-6-luna",
    });
  });

  test("codex OAuth persists newCredentials when present", async () => {
    let persisted: { access: string; refresh: string; expires: number; accountId: string } | null =
      null;
    await resolveCredential(
      makeOpts({
        env: {},
        apiUrl: "http://localhost:3013",
        apiKey: "example-test-api-key",
        _getValidCodexOAuth: async () => ({
          access: "at_codex",
          refresh: "rt_codex",
          expires: Date.now() + 3600_000,
          accountId: "acc-1",
        }),
        _getOAuthApiKey: async () => ({
          newCredentials: {
            access: "at_rotated",
            refresh: "rt_rotated",
            expires: 999_999,
          },
          apiKey: "example-codex-derived",
        }),
        _persistCodexOAuth: async (_url, _key, creds) => {
          persisted = creds;
        },
      }),
    );
    expect(persisted).not.toBeNull();
    expect(persisted!.access).toBe("at_rotated");
    expect(persisted!.refresh).toBe("rt_rotated");
    expect(persisted!.expires).toBe(999_999);
    expect(persisted!.accountId).toBe("acc-1"); // preserved from getValidCodexOAuth
  });

  test("AGENT_SWARM_CLAUDE_OAUTH_TOKEN mirror also resolves claude-cli (used in Stop-hook env)", async () => {
    // claude CLI strips CLAUDE_CODE_OAUTH_TOKEN from hook subprocesses;
    // claude-adapter.ts sets AGENT_SWARM_CLAUDE_OAUTH_TOKEN as a mirror so
    // the hook can still resolve the claude-cli fallback.
    const cred = await resolveCredential(
      makeOpts({ env: { AGENT_SWARM_CLAUDE_OAUTH_TOKEN: "example-mirror-oauth" } }),
    );
    expect(cred?.kind).toBe("claude-cli");
    if (cred?.kind === "claude-cli") {
      expect(cred.modelDefault).toBe("haiku");
    }
  });

  test("multi-cred precedence: OPENROUTER > ANTHROPIC > OPENAI > codex-OAuth > CLAUDE_CODE_OAUTH_TOKEN", async () => {
    const env = {
      OPENROUTER_API_KEY: "or",
      ANTHROPIC_API_KEY: "ant",
      OPENAI_API_KEY: "oai",
      CLAUDE_CODE_OAUTH_TOKEN: "claude",
    };
    let cred = await resolveCredential(makeOpts({ env }));
    expect(cred?.kind).toBe("openrouter");

    // Strip openrouter.
    cred = await resolveCredential(
      makeOpts({ env: { ...env, OPENROUTER_API_KEY: undefined } as NodeJS.ProcessEnv }),
    );
    expect(cred?.kind).toBe("anthropic");

    cred = await resolveCredential(
      makeOpts({
        env: {
          ...env,
          OPENROUTER_API_KEY: undefined,
          ANTHROPIC_API_KEY: undefined,
        } as NodeJS.ProcessEnv,
      }),
    );
    expect(cred?.kind).toBe("openai");

    cred = await resolveCredential(
      makeOpts({
        env: { CLAUDE_CODE_OAUTH_TOKEN: "claude" },
        apiUrl: "http://localhost:3013",
        apiKey: "k",
        _getValidCodexOAuth: async () => ({
          access: "a",
          refresh: "r",
          expires: Date.now() + 1_000_000,
          accountId: "acc",
        }),
        _getOAuthApiKey: async () => ({
          newCredentials: { access: "a", refresh: "r", expires: 1 },
          apiKey: "codex-k",
        }),
      }),
    );
    expect(cred?.kind).toBe("openai-codex");
  });

  test("no apiUrl/apiKey passed → codex OAuth probe is skipped entirely", async () => {
    let probed = false;
    const cred = await resolveCredential(
      makeOpts({
        env: { CLAUDE_CODE_OAUTH_TOKEN: "example-claude-token" },
        _getValidCodexOAuth: async () => {
          probed = true;
          return null;
        },
      }),
    );
    expect(probed).toBe(false);
    expect(cred?.kind).toBe("claude-cli");
  });

  test("with apiUrl/apiKey but codex OAuth not configured → falls through to CLAUDE_CODE_OAUTH_TOKEN", async () => {
    const cred = await resolveCredential(
      makeOpts({
        env: { CLAUDE_CODE_OAUTH_TOKEN: "example-claude-token" },
        apiUrl: "http://localhost:3013",
        apiKey: "k",
        _getValidCodexOAuth: async () => null,
      }),
    );
    expect(cred?.kind).toBe("claude-cli");
  });
});

describe("resolveCredentials", () => {
  test("returns every credential in precedence order", async () => {
    const creds = await resolveCredentials(
      makeOpts({
        env: {
          OPENROUTER_API_KEY: "example-or",
          ANTHROPIC_API_KEY: "example-ant",
          OPENAI_API_KEY: "example-oai",
          CLAUDE_CODE_OAUTH_TOKEN: "example-claude",
        },
      }),
    );
    expect(creds.map((cred) => cred.kind)).toEqual([
      "openrouter",
      "anthropic",
      "openai",
      "claude-cli",
    ]);
  });

  test("`kinds` restricts the lookup and `limit` stops early", async () => {
    const env = { OPENROUTER_API_KEY: "example-or", OPENAI_API_KEY: "example-oai" };
    const onlyOpenai = await resolveCredentials({ ...makeOpts({ env }), kinds: ["openai"] });
    expect(onlyOpenai.map((cred) => cred.kind)).toEqual(["openai"]);

    const first = await resolveCredentials({ ...makeOpts({ env }), limit: 1 });
    expect(first.map((cred) => cred.kind)).toEqual(["openrouter"]);

    const none = await resolveCredentials({ ...makeOpts({ env }), kinds: ["anthropic"] });
    expect(none).toEqual([]);
  });

  test("`kinds` order wins over the default precedence", async () => {
    const env = { OPENROUTER_API_KEY: "example-or", CLAUDE_CODE_OAUTH_TOKEN: "oat" };
    const creds = await resolveCredentials({
      ...makeOpts({ env }),
      kinds: ["claude-cli", "openrouter"],
    });
    expect(creds.map((cred) => cred.kind)).toEqual(["claude-cli", "openrouter"]);
  });

  test("MEMORY_RATER_MODEL pins only the kind its provider prefix names", async () => {
    const env = {
      OPENROUTER_API_KEY: "example-or",
      CLAUDE_CODE_OAUTH_TOKEN: "oat",
      MEMORY_RATER_MODEL: "haiku",
    };
    const creds = await resolveCredentials(makeOpts({ env }));
    expect(creds.map((cred) => [cred.kind, cred.modelDefault])).toEqual([
      ["openrouter", "openrouter/deepseek/deepseek-v4.1-flash"],
      ["claude-cli", "haiku"],
    ]);
  });

  test("the codex probe runs only when its kind is requested", async () => {
    let probed = 0;
    const base = {
      env: { OPENROUTER_API_KEY: "example-or" },
      apiUrl: "http://localhost:3013",
      apiKey: "k",
      _getValidCodexOAuth: async () => {
        probed++;
        return { access: "a", refresh: "r", expires: Date.now() + 60_000, accountId: "acct" };
      },
      _getOAuthApiKey: async () => ({ apiKey: "codex-access" }),
    };
    const envOnly = await resolveCredentials({
      ...makeOpts(base),
      kinds: ["openrouter", "openai"],
    });
    expect(envOnly.map((cred) => cred.kind)).toEqual(["openrouter"]);
    expect(probed).toBe(0);

    const codex = await resolveCredentials({ ...makeOpts(base), kinds: ["openai-codex"] });
    expect(codex.map((cred) => cred.kind)).toEqual(["openai-codex"]);
    expect(probed).toBe(1);

    const all = await resolveCredentials(makeOpts(base));
    expect(all.map((cred) => cred.kind)).toEqual(["openrouter", "openai-codex"]);
    expect(probed).toBe(2);
  });
});

describe("fireworks", () => {
  test("FIREWORKS_API_KEY resolves through env and through pi-ai's key lookup", async () => {
    for (const source of ["env", "fallback"] as const) {
      const cred = await resolveCredential(
        makeOpts({
          env: source === "env" ? { FIREWORKS_API_KEY: "fw-key" } : {},
          _getEnvApiKey: (provider) =>
            source === "fallback" && provider === "fireworks" ? "fw-key" : undefined,
        }),
      );
      expect(cred?.kind).toBe("fireworks");
      if (cred?.kind === "fireworks") {
        expect(cred.apiKey).toBe("fw-key");
        expect(cred.modelDefault).toBe("fireworks/accounts/fireworks/models/deepseek-v4p1-flash");
      }
    }
  });

  test("a comma-separated pool picks one member, never the joined string", async () => {
    const cred = await resolveCredential(
      makeOpts({ env: { FIREWORKS_API_KEY: "fw-first, fw-second" } }),
    );
    expect(cred?.kind).toBe("fireworks");
    if (cred?.kind === "fireworks") {
      expect(["fw-first", "fw-second"]).toContain(cred.apiKey);
    }
  });

  test("FIREWORKS_API_KEY does not outrank a key an operator set for this layer", async () => {
    // Precedence decision: existing callers keep their provider.
    for (const earlier of ["OPENROUTER_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"]) {
      const cred = await resolveCredential(
        makeOpts({ env: { FIREWORKS_API_KEY: "fw", [earlier]: "earlier-key" } }),
      );
      expect(cred?.kind).not.toBe("fireworks");
    }
    const only = await resolveCredential(makeOpts({ env: { FIREWORKS_API_KEY: "fw" } }));
    expect(only?.kind).toBe("fireworks");
  });
});

describe("amazon-bedrock", () => {
  /** pi-ai's `getEnvApiKey` answers the sentinel when the AWS chain is configured. */
  const awsChain = (provider: string) =>
    provider === "amazon-bedrock" ? "<authenticated>" : undefined;

  test("resolves from the credential chain plus a region, with no apiKey field", async () => {
    const cred = await resolveCredential(
      makeOpts({
        env: { AWS_PROFILE: "example-profile", AWS_REGION: "eu-west-1" },
        _getEnvApiKey: awsChain,
      }),
    );
    expect(cred).toEqual({
      kind: "amazon-bedrock",
      modelDefault: "amazon-bedrock/global.anthropic.claude-haiku-5-5",
      region: "eu-west-1",
    });
    // The shape is the design decision: there is no apiKey to fabricate.
    expect(cred && "apiKey" in cred).toBe(false);
  });

  test("an empty or blank AWS_REGION falls back to AWS_DEFAULT_REGION", async () => {
    // A compose file writes `AWS_REGION=${AWS_REGION:-}`, which sets the var to
    // an empty string. `??` would keep that and discard the real region, and
    // Bedrock would be skipped despite a valid AWS_DEFAULT_REGION.
    for (const blank of ["", "   "]) {
      const cred = await resolveCredential(
        makeOpts({
          env: { AWS_PROFILE: "p", AWS_REGION: blank, AWS_DEFAULT_REGION: "eu-west-1" },
          _getEnvApiKey: awsChain,
        }),
      );
      expect(cred?.kind).toBe("amazon-bedrock");
      if (cred?.kind === "amazon-bedrock") expect(cred.region).toBe("eu-west-1");
    }
  });

  test("no region → clean no-op rather than a guessed us-east-1", async () => {
    const cred = await resolveCredential(
      makeOpts({ env: { AWS_PROFILE: "p" }, _getEnvApiKey: awsChain }),
    );
    expect(cred).toBeNull();
  });

  test("no credential chain → clean no-op even with a region", async () => {
    expect(await resolveCredential(makeOpts({ env: { AWS_REGION: "us-east-1" } }))).toBeNull();
  });

  test("sits after fireworks and after every key-based kind", async () => {
    const withKeys = await resolveCredentials(
      makeOpts({
        env: {
          OPENROUTER_API_KEY: "or",
          FIREWORKS_API_KEY: "fw",
          AWS_PROFILE: "p",
          AWS_REGION: "us-east-1",
        },
        _getEnvApiKey: awsChain,
      }),
    );
    expect(withKeys.map((cred) => cred.kind)).toEqual([
      "openrouter",
      "fireworks",
      "amazon-bedrock",
    ]);

    const ambientOnly = await resolveCredentials(
      makeOpts({
        env: { AWS_PROFILE: "p", AWS_REGION: "us-east-1" },
        _getEnvApiKey: awsChain,
      }),
    );
    expect(ambientOnly.map((cred) => cred.kind)).toEqual(["amazon-bedrock"]);
  });
});
