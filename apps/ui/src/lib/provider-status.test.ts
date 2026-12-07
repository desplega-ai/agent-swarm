import { describe, expect, test } from "bun:test";
import type { OAuthAppSummary, OAuthAuthorization, SwarmConfig } from "../api/types";
import { INTEGRATIONS } from "./integrations-catalog";
import {
  deriveProviderStatus,
  OAUTH_ONLY_TOOLS,
  type ProviderStatusInputs,
} from "./provider-status";

function row(key: string): SwarmConfig {
  return {
    id: `test-${key}`,
    scope: "global",
    scopeId: null,
    key,
    value: `value-${key}`,
    isSecret: false,
    envPath: null,
    description: null,
    createdAt: "2026-11-04T00:00:00.000Z",
    lastUpdatedAt: "2026-11-04T00:00:00.000Z",
    encrypted: false,
    exportToEnv: true,
  };
}

function authorization(status: OAuthAuthorization["status"] = "active"): OAuthAuthorization {
  return {
    id: `auth-${status}`,
    label: "default",
    accountEmail: "taras@example.test",
    status,
    expiresAt: null,
    scope: null,
    hasRefreshToken: true,
    lastErrorMessage: null,
    lastRefreshedAt: null,
    createdAt: "2026-11-04T00:00:00.000Z",
    updatedAt: "2026-11-04T00:00:00.000Z",
  };
}

function app(provider: string, authorizations: OAuthAuthorization[] = []): OAuthAppSummary {
  return {
    id: `app-${provider}`,
    provider,
    clientId: `${provider}-client`,
    authorizeUrl: "https://example.test/authorize",
    tokenUrl: "https://example.test/token",
    redirectUri: "https://swarm.example.test/api/oauth/callback",
    scopes: ["read"],
    tokenAuthStyle: "body",
    tokenBodyFormat: "form",
    source: "curated-prefill",
    tokenStatus: "missing",
    authorizations,
    createdAt: "2026-11-04T00:00:00.000Z",
    updatedAt: "2026-11-04T00:00:00.000Z",
  };
}

function byId(id: string) {
  const def = [...INTEGRATIONS, ...OAUTH_ONLY_TOOLS].find((candidate) => candidate.id === id);
  if (!def) throw new Error(`Missing tool: ${id}`);
  return def;
}

function inputs(partial: Partial<ProviderStatusInputs> = {}): ProviderStatusInputs {
  return { configs: [], presence: {}, oauthApps: [], scriptConnections: [], ...partial };
}

const LINEAR_KEYS = ["LINEAR_CLIENT_ID", "LINEAR_CLIENT_SECRET", "LINEAR_SIGNING_SECRET"].map(row);

describe("deriveProviderStatus", () => {
  test("Linear with keys only: configured, no OAuth app", () => {
    const status = deriveProviderStatus(byId("linear"), inputs({ configs: LINEAR_KEYS }));
    expect(status).toEqual({
      configured: "configured",
      oauth: "none",
      accounts: 0,
      scriptConnections: 0,
    });
  });

  test("a revoked or expired authorization does not count as authorized", () => {
    const status = deriveProviderStatus(
      byId("linear"),
      inputs({ oauthApps: [app("linear", [authorization("revoked"), authorization("expired")])] }),
    );
    expect(status.oauth).toBe("app");
    expect(status.accounts).toBe(0);
  });
});
