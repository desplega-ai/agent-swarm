/**
 * `agent-swarm grok-login`: wraps the Grok CLI device flow in a temp
 * GROK_HOME, stores auth.json in the first free `grok_oauth_<slot>`, and
 * always removes the temp dir.
 */

import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseGrokLoginArgs, runGrokLogin } from "../commands/grok-login";

const AUTH = { access_token: "access-token-login", refresh_token: "refresh-token-login" };

function harness(overrides: {
  slots?: number[];
  loginCode?: number;
  writeAuth?: boolean;
  slotArgs?: string[];
}) {
  const logs: string[] = [];
  const errors: string[] = [];
  const stored: Array<{ slot: number; auth: unknown }> = [];
  const seenHomes: string[] = [];
  let exitCode: number | undefined;

  const args = overrides.slotArgs ?? [];
  const run = runGrokLogin(args, {
    resolveConfig: async () => ({
      apiUrl: "http://api",
      apiKey: "key",
      slot: parseGrokLoginArgs(args).slot,
    }),
    loadAllSlots: async () => (overrides.slots ?? []).map((slot) => ({ slot, auth: AUTH })),
    runLoginCommand: async (grokHome) => {
      seenHomes.push(grokHome);
      if (overrides.writeAuth !== false) {
        await Bun.write(join(grokHome, "auth.json"), JSON.stringify(AUTH));
      }
      return overrides.loginCode ?? 0;
    },
    store: async (_url, _key, auth, slot) => {
      stored.push({ slot, auth });
    },
    log: (message) => logs.push(message),
    error: (message) => errors.push(message),
    exit: (code) => {
      exitCode = code;
    },
  });
  return { run, logs, errors, stored, seenHomes, exitCode: () => exitCode };
}

describe("parseGrokLoginArgs", () => {
  test("parses flags and help", () => {
    expect(parseGrokLoginArgs(["--api-url", "http://x", "--api-key", "k", "--slot", "2"])).toEqual({
      apiUrl: "http://x",
      apiKey: "k",
      slot: 2,
      showHelp: false,
    });
    expect(parseGrokLoginArgs(["-h"]).showHelp).toBe(true);
  });
});

describe("runGrokLogin", () => {
  test("stores auth.json in the first free slot and removes the temp home", async () => {
    const h = harness({ slots: [0, 2] });
    await h.run;
    expect(h.stored).toEqual([{ slot: 1, auth: AUTH }]);
    expect(h.exitCode()).toBeUndefined();
    expect(h.seenHomes).toHaveLength(1);
    expect(existsSync(h.seenHomes[0]!)).toBe(false);
    expect(h.logs.join("\n")).toContain("Credentials stored successfully in slot 1");
  });

  test("honours an explicit --slot", async () => {
    const h = harness({ slots: [0], slotArgs: ["--slot", "5"] });
    await h.run;
    expect(h.stored).toEqual([{ slot: 5, auth: AUTH }]);
  });

  test("rejects an out-of-range --slot", async () => {
    const h = harness({ slotArgs: ["--slot", "101"] });
    await h.run;
    expect(h.stored).toEqual([]);
    expect(h.exitCode()).toBe(1);
  });

  test("fails when the CLI exits non-zero", async () => {
    const h = harness({ loginCode: 2 });
    await h.run;
    expect(h.stored).toEqual([]);
    expect(h.exitCode()).toBe(1);
    expect(h.errors.join("\n")).toContain("exited with code 2");
  });

  test("fails when the CLI wrote no auth.json", async () => {
    const h = harness({ writeAuth: false });
    await h.run;
    expect(h.stored).toEqual([]);
    expect(h.exitCode()).toBe(1);
    expect(h.errors.join("\n")).toContain("auth.json");
  });

  test("prints help without touching the API", async () => {
    const h = harness({ slotArgs: ["--help"] });
    await h.run;
    expect(h.stored).toEqual([]);
    expect(h.logs.join("\n")).toContain("grok-login");
  });
});
