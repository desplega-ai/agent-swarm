/**
 * Grok (SuperGrok) OAuth pool: opaque auth.json round-trips, slot counting,
 * and the locked refresh write-back that keeps two concurrent sessions from
 * corrupting one slot.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  hasGrokOAuthPoolSlots,
  isGrokOAuthConfigKey,
} from "../providers/grok-oauth/env-keys";
import {
  loadAllGrokOAuthSlots,
  persistGrokOAuthAfterSession,
} from "../providers/grok-oauth/storage";
import {
  loadGlobalConfigsIntoEnv,
  upsertSwarmConfig,
  deleteSwarmConfig,
} from "../be/db";
import { initDb, closeDb } from "../be/db";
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
      if (url.includes("/api/config/resolved")) {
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
      expect(put?.body).toEqual({ lockOwner: "owner-1", auth: AUTH_REFRESHED });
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
      if (url.includes("/api/config/resolved")) {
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
    const testKey = `grok_oauth_0_${Date.now()}`;

    await upsertSwarmConfig({
      scope: "global",
      key: testKey,
      value: JSON.stringify({ access_token: "test-token" }),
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
      await deleteSwarmConfig({ scope: "global", key: testKey });
    }
  });
});
