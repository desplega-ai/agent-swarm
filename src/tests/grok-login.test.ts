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

  test("B3: fails loudly when listing slots returns HTTP 503 instead of overwriting slot 0", async () => {
    const errors: string[] = [];
    const stored: number[] = [];
    let exitCode: number | undefined;
    await runGrokLogin([], {
      resolveConfig: async () => ({ apiUrl: "http://api", apiKey: "key", slot: undefined }),
      loadAllSlots: async (_url, _key, opts) => {
        expect(opts?.throwOnError).toBe(true);
        throw new Error("Failed to load Grok OAuth slots: HTTP 503");
      },
      runLoginCommand: async (grokHome) => {
        await Bun.write(join(grokHome, "auth.json"), JSON.stringify(AUTH));
        return 0;
      },
      store: async (_url, _key, _auth, slot) => {
        stored.push(slot);
      },
      log: () => {},
      error: (m) => errors.push(m),
      exit: (code) => {
        exitCode = code;
      },
    });
    expect(exitCode).toBe(1);
    expect(stored).toEqual([]);
    expect(errors.join("\n")).toContain("503");
  });

  test("B4: removes temp GROK_HOME and auth.json in a real child process when PUT fails", async () => {
    const script = `
      import { join } from "node:path";
      import { runGrokLogin } from "./src/commands/grok-login";
      let seen = "";
      await runGrokLogin(["--slot", "0"], {
        resolveConfig: async () => ({ apiUrl: "http://127.0.0.1:1", apiKey: "k", slot: 0 }),
        runLoginCommand: async (home) => {
          seen = home;
          await Bun.write(join(home, "auth.json"), JSON.stringify({ refresh_token: ["fixture", "rt", "1234"].join("-") }));
          console.log("GROK_HOME=" + home);
          return 0;
        },
        store: async () => {
          throw new Error("HTTP 500 store failed");
        },
      });
    `;
    const proc = Bun.spawn(["bun", "-e", script], {
      cwd: process.cwd(),
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = await new Response(proc.stdout).text();
    const code = await proc.exited;
    expect(code).toBe(1);
    const match = /GROK_HOME=(.+)/.exec(stdout);
    expect(match).not.toBeNull();
    expect(existsSync(match![1]!.trim())).toBe(false);
  });
});
