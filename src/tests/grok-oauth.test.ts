/**
 * Grok (SuperGrok) OAuth pool: opaque auth.json round-trips, slot counting,
 * and the locked refresh write-back that keeps two concurrent sessions from
 * corrupting one slot.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { closeDb, deleteSwarmConfig, getSwarmConfigs, initDb, upsertSwarmConfig } from "../be/db";
import { acquireOAuthRefreshLock } from "../be/db-queries/oauth";
import { credentialFingerprint } from "../commands/credential-refresh";
import { validateProviderCredentials } from "../commands/provider-credentials";
import {
  createSessionReportingAuthFailure,
  resolveGrokOAuthCredentialInfo,
} from "../commands/runner";
import { loadGlobalConfigsIntoEnv } from "../http/core";
import { handleGrokOAuthSlots } from "../http/grok-oauth-slots";
import {
  deriveGrokKeySuffix,
  grokAuthJsonChanged,
  parseGrokAuthJson,
  readGrokAuthJson,
  redactGrokTokens,
  writeGrokAuthJson,
} from "../providers/grok-oauth/auth-json";
import {
  countGrokOAuthPoolSlots,
  GROK_OAUTH_POOL_SLOTS_ENV,
  hasGrokOAuthPoolSlots,
  isGrokOAuthConfigKey,
} from "../providers/grok-oauth/env-keys";
import {
  loadAllGrokOAuthSlots,
  persistGrokOAuthAfterSession,
} from "../providers/grok-oauth/storage";
import { KeySpendCapError } from "../utils/credentials";
import { setRequestAuth } from "../utils/request-auth-context";

initDb(":memory:");

afterAll(() => {
  closeDb();
});

const AUTH = { access_token: "access-token-aaaaaaaa", refresh_token: "refresh-token-aaaaaaaa" };
const AUTH_REFRESHED = { ...AUTH, refresh_token: "refresh-token-bbbbbbbb" };

describe("grok auth.json helpers", () => {
  test("parses only non-empty JSON objects", () => {
    expect(parseGrokAuthJson('{"a":1}')).toEqual({ a: 1 });
    expect(parseGrokAuthJson("not-json")).toBeNull();
    expect(parseGrokAuthJson("[]")).toBeNull();
    expect(parseGrokAuthJson("{}")).toBeNull();
  });

  test("key suffix is stable, slot-scoped, and carries no token material", () => {
    const a = deriveGrokKeySuffix(AUTH, 0);
    expect(deriveGrokKeySuffix(AUTH, 0)).toBe(a);
    expect(deriveGrokKeySuffix(AUTH, 1)).not.toBe(a);
    expect(deriveGrokKeySuffix(AUTH_REFRESHED, 0)).not.toBe(a);
    expect(a).not.toContain("access-token");
    expect(a.endsWith("-0")).toBe(true);
  });

  test("key suffix survives a token refresh when the payload names the account", () => {
    const before = { account: { email: "dev@example.com" }, access_token: "old-access-1111" };
    const after = { account: { email: "dev@example.com" }, access_token: "new-access-2222" };
    expect(deriveGrokKeySuffix(after, 2)).toBe(deriveGrokKeySuffix(before, 2));
    expect(deriveGrokKeySuffix(after, 3)).not.toBe(deriveGrokKeySuffix(before, 2));
  });

  test("change detection ignores key order", () => {
    expect(grokAuthJsonChanged({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(false);
    expect(grokAuthJsonChanged(AUTH, AUTH_REFRESHED)).toBe(true);
    expect(grokAuthJsonChanged(null, AUTH)).toBe(true);
    expect(grokAuthJsonChanged(null, null)).toBe(false);
  });

  test("redacts token material", () => {
    const text = `access=${AUTH.access_token} refresh=${AUTH.refresh_token}`;
    const out = redactGrokTokens(text, AUTH);
    expect(out).not.toContain(AUTH.access_token);
    expect(out).not.toContain(AUTH.refresh_token);
  });

  test("writes auth.json with mode 0600 and reads it back", async () => {
    const home = await mkdtemp(join(tmpdir(), "grok-oauth-test-"));
    try {
      await writeGrokAuthJson(home, AUTH);
      const mode = (await stat(join(home, "auth.json"))).mode & 0o777;
      expect(mode).toBe(0o600);
      expect(await readGrokAuthJson(home)).toEqual(AUTH);
      expect(JSON.parse(await readFile(join(home, "auth.json"), "utf8"))).toEqual(AUTH);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("grok oauth config keys", () => {
  test("recognises legacy and slot keys only", () => {
    expect(isGrokOAuthConfigKey("grok_oauth")).toBe(true);
    expect(isGrokOAuthConfigKey("grok_oauth_3")).toBe(true);
    expect(isGrokOAuthConfigKey("grok_oauth_foo")).toBe(false);
    expect(isGrokOAuthConfigKey("codex_oauth_0")).toBe(false);
  });

  test("counts slots with a legacy row as slot 0", () => {
    const rows = [
      { key: "grok_oauth", value: "{}" },
      { key: "grok_oauth_1", value: "{}" },
      { key: "grok_oauth_2", value: "" },
      { key: "grok_oauth_3", value: "***", isSecret: true },
      { key: "unrelated", value: "x" },
    ];
    expect(countGrokOAuthPoolSlots(rows)).toBe(2);
    expect(hasGrokOAuthPoolSlots({ GROK_OAUTH_POOL_SLOTS: "2" })).toBe(true);
    expect(hasGrokOAuthPoolSlots({})).toBe(false);
  });
});

describe("grok oauth storage", () => {
  test("loads legacy and slot rows sorted by slot", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          configs: [
            { key: "grok_oauth_2", value: JSON.stringify({ slot: 2 }) },
            { key: "grok_oauth", value: JSON.stringify({ slot: "legacy" }) },
            { key: "grok_oauth_1", value: "not-json" },
          ],
        }),
      )) as unknown as typeof fetch;
    try {
      const slots = await loadAllGrokOAuthSlots("http://api", "key");
      expect(slots.map((s) => s.slot)).toEqual([0, 2]);
      expect(slots[0]!.auth).toEqual({ slot: "legacy" });
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("does not write back when auth.json did not change", async () => {
    const realFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response("{}");
    }) as unknown as typeof fetch;
    try {
      await persistGrokOAuthAfterSession("http://api", "key", 0, AUTH, { ...AUTH });
      expect(calls).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("persists a refreshed payload to its slot under the lock", async () => {
    const realFetch = globalThis.fetch;
    const requests: Array<{ url: string; method: string; body: unknown }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      requests.push({
        url,
        method: init?.method ?? "GET",
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      if (url.includes("/api/oauth/refresh-locks/grok:0") && (init?.method ?? "GET") === "POST") {
        return new Response(JSON.stringify({ owner: "owner-1" }));
      }
      if (url.includes("/api/oauth/refresh-locks/grok:0"))
        return new Response(null, { status: 204 });
      if (url.includes("/api/config?scope=global")) {
        return new Response(
          JSON.stringify({ configs: [{ key: "grok_oauth_0", value: JSON.stringify(AUTH) }] }),
        );
      }
      if (url.includes("/api/grok-oauth/slots/0/credentials")) {
        return new Response(JSON.stringify({ slot: 0, key: "grok_oauth_0" }));
      }
      return new Response("unexpected", { status: 500 });
    }) as unknown as typeof fetch;
    try {
      await persistGrokOAuthAfterSession("http://api", "key", 0, AUTH, AUTH_REFRESHED);
      const put = requests.find((r) => r.url.includes("/api/grok-oauth/slots/0/credentials"));
      expect(put?.method).toBe("PUT");
      expect(put?.body).toEqual({ lockOwner: "owner-1", auth: AUTH_REFRESHED, expectedAuth: AUTH });
      const released = requests.find(
        (r) => r.url.includes("/api/oauth/refresh-locks/grok:0") && r.method === "DELETE",
      );
      expect(released?.body).toEqual({ owner: "owner-1" });
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("discards a stale refresh when another session already wrote the slot", async () => {
    const realFetch = globalThis.fetch;
    const requests: Array<{ url: string; method: string }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, method: init?.method ?? "GET" });
      if (url.includes("/api/oauth/refresh-locks/grok:0") && (init?.method ?? "GET") === "POST") {
        return new Response(JSON.stringify({ owner: "owner-2" }));
      }
      if (url.includes("/api/oauth/refresh-locks/grok:0"))
        return new Response(null, { status: 204 });
      if (url.includes("/api/config?scope=global")) {
        return new Response(
          JSON.stringify({
            configs: [
              { key: "grok_oauth_0", value: JSON.stringify({ ...AUTH, refresh_token: "newer" }) },
            ],
          }),
        );
      }
      return new Response("unexpected", { status: 500 });
    }) as unknown as typeof fetch;
    try {
      await persistGrokOAuthAfterSession("http://api", "key", 0, AUTH, AUTH_REFRESHED);
      expect(requests.some((r) => r.url.includes("/api/grok-oauth/slots/0/credentials"))).toBe(
        false,
      );
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("grok oauth env injection exclusion", () => {
  test("grok_oauth_0 is excluded from process.env after loadGlobalConfigsIntoEnv", async () => {
    const testKey = "grok_oauth_0";
    const created = await upsertSwarmConfig({
      scope: "global",
      key: testKey,
      value: JSON.stringify({ access_token: ["fixture", "val", "123456"].join("-") }),
      isSecret: true,
    });

    const before = process.env[testKey];
    try {
      delete process.env[testKey];
      await loadGlobalConfigsIntoEnv(true);
      expect(process.env[testKey]).toBeUndefined();
    } finally {
      if (before !== undefined) process.env[testKey] = before;
      else delete process.env[testKey];
      await deleteSwarmConfig(created.id);
    }
  });
});

describe("grok oauth B1-B9 regressions", () => {
  test("B5: nested arrays in auth.json redact without throwing ReferenceError", () => {
    const payload = {
      access_token: ["fixture", "acc", "1111"].join("-"),
      scopes: ["openid", "profile"],
      nested: [{ refresh_token: ["fixture", "ref", "2222"].join("-") }],
    };
    const text = "failed with fixture-acc-1111 and fixture-ref-2222";
    const redacted = redactGrokTokens(text, payload);
    expect(redacted).not.toContain(["fixture", "acc", "1111"].join("-"));
    expect(redacted).not.toContain(["fixture", "ref", "2222"].join("-"));
  });

  test("B2: loadAllGrokOAuthSlots reads only global scope and ignores shadowing agent rows", async () => {
    const realFetch = globalThis.fetch;
    const seenUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      seenUrls.push(url);
      return new Response(
        JSON.stringify({
          configs: [
            {
              key: "grok_oauth_0",
              scope: "agent",
              value: JSON.stringify({ access_token: ["fixture", "agent", "9999"].join("-") }),
            },
            {
              key: "grok_oauth_0",
              scope: "global",
              value: JSON.stringify(AUTH),
              lastUpdatedAt: "2026-12-13T00:00:00.000Z",
            },
          ],
        }),
      );
    }) as unknown as typeof fetch;
    try {
      const slots = await loadAllGrokOAuthSlots("http://api", "key");
      expect(seenUrls[0]).toContain("/api/config?scope=global&includeSecrets=true");
      expect(slots).toHaveLength(1);
      expect(slots[0]?.auth).toEqual(AUTH);
      expect(slots[0]?.lastUpdatedAt).toBe("2026-12-13T00:00:00.000Z");
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  async function callSlotHandler(
    method: string,
    path: string,
    body: unknown,
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    const raw = JSON.stringify(body);
    let status = 200;
    let payload = "";
    const req = Object.assign(Readable.from([Buffer.from(raw)]), {
      method,
      headers: { authorization: "Bearer test-op-key", "content-type": "application/json" },
    }) as unknown as IncomingMessage;
    const res = {
      writeHead(code: number) {
        status = code;
      },
      setHeader() {},
      end(chunk?: string) {
        payload = chunk ?? "";
      },
    } as unknown as ServerResponse;
    const segments = path.split("/").filter(Boolean);
    setRequestAuth(req, { kind: "operator", fingerprint: "test-op" });
    await handleGrokOAuthSlots(req, res, segments, new URLSearchParams());
    return { status, json: payload ? (JSON.parse(payload) as Record<string, unknown>) : {} };
  }

  test("B1: slot PUT rejects stale refresh after concurrent replacement or deletion", async () => {
    const slot = 89;
    const key = `grok_oauth_${slot}`;
    const original = await upsertSwarmConfig({
      scope: "global",
      key,
      value: JSON.stringify(AUTH),
      isSecret: true,
    });
    const lockOwner = await acquireOAuthRefreshLock(`grok:${slot}`, 60_000);
    expect(lockOwner).not.toBeNull();
    try {
      // Simulate operator replacing slot 89 between worker GET and PUT.
      const replacedAuth = {
        access_token: ["fixture", "op", "aaaa"].join("-"),
        refresh_token: ["fixture", "op", "rt"].join("-"),
      };
      const replaced = await upsertSwarmConfig({
        scope: "global",
        key,
        value: JSON.stringify(replacedAuth),
        isSecret: true,
      });

      const stalePut = await callSlotHandler("PUT", `/api/grok-oauth/slots/${slot}/credentials`, {
        lockOwner: lockOwner!,
        auth: AUTH_REFRESHED,
        expectedUpdatedAt: original.lastUpdatedAt,
        expectedAuth: AUTH,
      });
      expect(stalePut.status).toBe(409);

      const currentAfterStale = (await getSwarmConfigs({ scope: "global", key }))[0];
      expect(JSON.parse(currentAfterStale!.value)).toEqual(replacedAuth);

      // Now delete the slot and ensure stale refresh cannot resurrect it.
      await deleteSwarmConfig(replaced.id);
      const deletedPut = await callSlotHandler("PUT", `/api/grok-oauth/slots/${slot}/credentials`, {
        lockOwner: lockOwner!,
        auth: AUTH_REFRESHED,
        expectedUpdatedAt: replaced.lastUpdatedAt,
        expectedAuth: replacedAuth,
      });
      expect(deletedPut.status).toBe(409);
      expect(await getSwarmConfigs({ scope: "global", key })).toHaveLength(0);
    } finally {
      for (const row of await getSwarmConfigs({ scope: "global", key })) {
        await deleteSwarmConfig(row.id);
      }
    }
  });

  test("B3: POST /api/grok-oauth/slots allocates distinct slots for concurrent default logins", async () => {
    const beforeRows = await getSwarmConfigs({ scope: "global" });
    const existingIds = new Set(beforeRows.map((r) => r.id));
    try {
      const [a, b] = await Promise.all([
        callSlotHandler("POST", "/api/grok-oauth/slots", {
          auth: { access_token: ["fixture", "login", "a1111"].join("-") },
        }),
        callSlotHandler("POST", "/api/grok-oauth/slots", {
          auth: { access_token: ["fixture", "login", "b2222"].join("-") },
        }),
      ]);
      expect(a.status).toBe(200);
      expect(b.status).toBe(200);
      expect(a.json.slot).not.toBe(b.json.slot);
    } finally {
      for (const row of await getSwarmConfigs({ scope: "global" })) {
        if (!existingIds.has(row.id) && /^grok_oauth_\d+$/.test(row.key)) {
          await deleteSwarmConfig(row.id);
        }
      }
    }
  });

  test("B6: resolveGrokOAuthCredentialInfo throws KeySpendCapError on exhausted pool and skips blocked slots in sparse pools", async () => {
    const realFetch = globalThis.fetch;
    // Case 1: only slot 0, spend-capped -> must throw KeySpendCapError (not pick slot 0)
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/api/config")) {
        return new Response(
          JSON.stringify({
            configs: [{ key: "grok_oauth_0", scope: "global", value: JSON.stringify(AUTH) }],
          }),
        );
      }
      if (url.includes("/api/keys/available")) {
        return new Response(JSON.stringify({ availableIndices: [], spendCappedIndices: [0] }));
      }
      return new Response("unexpected", { status: 500 });
    }) as unknown as typeof fetch;
    try {
      await expect(resolveGrokOAuthCredentialInfo("http://api", "key")).rejects.toBeInstanceOf(
        KeySpendCapError,
      );
    } finally {
      globalThis.fetch = realFetch;
    }

    // Case 2: sparse pool (slot 2 exists, slot 0/1 are gaps) and slot 2 is rejected -> must return null, never slot 2
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/api/config")) {
        return new Response(
          JSON.stringify({
            configs: [{ key: "grok_oauth_2", scope: "global", value: JSON.stringify(AUTH) }],
          }),
        );
      }
      if (url.includes("/api/keys/available")) {
        return new Response(
          JSON.stringify({
            availableIndices: [0, 1],
            spendCappedIndices: [],
            rejectedIndices: [2],
          }),
        );
      }
      return new Response("unexpected", { status: 500 });
    }) as unknown as typeof fetch;
    try {
      const picked = await resolveGrokOAuthCredentialInfo("http://api", "key");
      expect(picked).toBeNull();
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("B7: startup 429 reports rate-limit cooldown and startup 401 reports auth failure before rethrowing", async () => {
    const realFetch = globalThis.fetch;
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({
        url,
        body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
      });
      return new Response(JSON.stringify({ ok: true }));
    }) as unknown as typeof fetch;
    try {
      await expect(
        createSessionReportingAuthFailure(
          {
            createSession: async () => {
              throw new Error("HTTP 429 Too Many Requests: rate limit exceeded");
            },
          },
          {} as Parameters<typeof createSessionReportingAuthFailure>[1],
          {
            apiUrl: "http://api",
            apiKey: "key",
            credential: { keyType: "GROK_OAUTH", keySuffix: "slot-0", keyIndex: 0 },
            taskId: "task-429",
          },
        ),
      ).rejects.toThrow("429 Too Many Requests");
      expect(
        calls.some((c) => c.url.includes("/api/keys/report-rate-limit") && c.body.keyIndex === 0),
      ).toBe(true);

      await expect(
        createSessionReportingAuthFailure(
          {
            createSession: async () => {
              throw new Error("HTTP 401 Unauthorized: invalid_grant");
            },
          },
          {} as Parameters<typeof createSessionReportingAuthFailure>[1],
          {
            apiUrl: "http://api",
            apiKey: "key",
            credential: { keyType: "GROK_OAUTH", keySuffix: "slot-1", keyIndex: 1 },
            taskId: "task-401",
          },
        ),
      ).rejects.toThrow("401 Unauthorized");
      expect(
        calls.some((c) => c.url.includes("/api/keys/report-auth-failure") && c.body.keyIndex === 1),
      ).toBe(true);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("B8: credentialFingerprint changes when the last Grok OAuth pool slot is removed", () => {
    const withSlot = credentialFingerprint({ [GROK_OAUTH_POOL_SLOTS_ENV]: "1" });
    const withoutSlot = credentialFingerprint({ [GROK_OAUTH_POOL_SLOTS_ENV]: undefined });
    expect(withSlot).not.toBe(withoutSlot);
  });

  test("B9: checkProviderCredentials probes explicit XAI_API_KEY even when Grok OAuth slots exist", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response("Unauthorized", { status: 401 })) as unknown as typeof fetch;
    try {
      const result = await validateProviderCredentials("grok", {
        XAI_API_KEY: ["fixture", "xai", "123456"].join("-"),
        [GROK_OAUTH_POOL_SLOTS_ENV]: "2",
      });
      expect(result.ok).toBe(false);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
