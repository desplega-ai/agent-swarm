import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { createApp } from "../apps/store";
import { closeDb, getDbClient, initDb } from "../be/db";
import { typecheckScript, typecheckWithAmbient } from "../be/scripts/typecheck";
import { compileInWorker, terminateTypecheckWorker } from "../be/scripts/typecheck-client";

const TEST_DB_PATH = "./test-scripts-typecheck.sqlite";

async function removeDbFiles(path: string): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(path + suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

const appDefinition = {
  models: {
    issue: {
      columns: {
        title: { kind: "string", required: true },
        status: { kind: "enum", enum: ["open", "urgent"] },
      },
    },
  },
  queries: {
    byStatus: { model: "issue", filter: { status: { $param: "status" } } },
  },
  pages: { main: { root: "root", elements: { root: { type: "Container", props: {} } } } },
  defaultPage: "main",
};

beforeAll(async () => {
  await removeDbFiles(TEST_DB_PATH);
  initDb(TEST_DB_PATH);
});

beforeEach(async () => {
  await getDbClient().run("DELETE FROM apps");
});

afterAll(async () => {
  closeDb();
  await removeDbFiles(TEST_DB_PATH);
});

describe("typecheckScript", () => {
  test("task_send requires a routing note for explicit assignments at typecheck", async () => {
    const missing = await typecheckScript(`
      import type { ScriptContext } from "swarm-sdk";
      export default async function(args: unknown, ctx: ScriptContext) {
        return ctx.swarm.task_send({ task: "work", agentId: "worker", routingReason: "skill" });
      }
    `);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.diagnostics.join("\n")).toContain("routingNote");

    const valid = await typecheckScript(`
      import type { ScriptContext } from "swarm-sdk";
      export default async function(args: unknown, ctx: ScriptContext) {
        await ctx.swarm.task_send({ task: "work", agentId: "worker", routingReason: "skill", routingNote: "Owns this code path" });
        await ctx.swarm.task_send({ task: "pool work" });
        await ctx.swarm.task_send({ task: "continue", parentTaskId: "parent" });
      }
    `);
    expect(valid).toEqual({ ok: true });
  });

  test("ctx.fs and ctx.sh typecheck in saved scripts", async () => {
    const valid = await typecheckScript(`
      import type { ScriptContext } from "swarm-sdk";
      export default async function(args: unknown, ctx: ScriptContext) {
        await ctx.fs.writeFile("/afs/notes/a.md", "hello");
        const text: string = await ctx.fs.readFile("notes/a.md");
        const { stdout, exitCode } = await ctx.sh("grep -rn hello .", { cwd: "/afs" });
        return { text, stdout, exitCode, names: await ctx.fs.readdir("/afs") };
      }
    `);
    expect(valid).toEqual({ ok: true });

    const wrong = await typecheckScript(`
      import type { ScriptContext } from "swarm-sdk";
      export default async function(args: unknown, ctx: ScriptContext) {
        const n: number = await ctx.fs.readFile("/afs/a.md");
        return n;
      }
    `);
    expect(wrong.ok).toBe(false);
  });

  test("accepts ES2022 globals: JSON, Math, Date, Number, String, Error, isFinite, encodeURIComponent, parseInt, parseFloat", async () => {
    const source = `
      export default async () => {
        const a = JSON.stringify({});
        const b = Math.floor(3.7);
        const c = new Date().toISOString();
        const d = Number("3");
        const e = String(1);
        if (!isFinite(d)) throw new Error("not finite");
        const f = encodeURIComponent("x");
        const g = parseInt("3", 10) + parseFloat("1.5");
        return { a, b, c, d, e, f, g };
      };
    `;
    expect((await typecheckScript(source)).ok).toBe(true);
  });

  test("accepts the global fetch + Request/Response/Headers/URLSearchParams shapes", async () => {
    const source = `
      export default async (args: { url: string }): Promise<{ ok: boolean; status: number; body: string; qs: string }> => {
        const req = new Request(args.url, { method: "GET", headers: { Accept: "application/json" } });
        const res: Response = await fetch(req);
        const body: string = await res.text();
        const params: URLSearchParams = new URLSearchParams({ a: "1", b: "2" });
        return { ok: res.ok, status: res.status, body, qs: params.toString() };
      };
    `;
    expect((await typecheckScript(source)).ok).toBe(true);
  });

  test("accepts URL construction + console + setTimeout + crypto.randomUUID", async () => {
    const source = `
      export default async () => {
        const u: URL = new URL("https://example.com/path?x=1");
        console.log("hostname", u.hostname);
        const id: string = crypto.randomUUID();
        await new Promise<void>((r: () => void) => setTimeout(r, 1));
        return { id, host: u.hostname };
      };
    `;
    expect((await typecheckScript(source)).ok).toBe(true);
  });

  test("rejects actual type errors and returns structured diagnostics with location, code, severity", async () => {
    const result = await typecheckScript(`
      export default async () => {
        const x: number = "not a number";
        return x;
      };
    `);
    expect(result.ok).toBe(false);
    if (result.ok) return;

    expect(result.structured.length).toBeGreaterThan(0);
    const d = result.structured[0];
    expect(d.severity).toBe("error");
    expect(d.code).toBe(2322);
    expect(d.file).toContain("user-script.ts");
    expect(d.line).toBeGreaterThan(0);
    expect(d.column).toBeGreaterThan(0);
    expect(d.message).toContain("string");
    expect(d.message).toContain("number");
  });

  test("still rejects unknown ctx.swarm tools (SDK surface enforcement still works)", async () => {
    const result = await typecheckScript(`
      import type { ScriptContext } from "swarm-sdk";
      export default async (_args: unknown, ctx: ScriptContext) => ctx.swarm.no_such_tool({});
    `);
    expect(result.ok).toBe(false);
  });

  test("does NOT include lib.dom.d.ts wholesale — DOM-only globals stay rejected", async () => {
    // window/document/localStorage are intentionally NOT exposed by the runtime
    // and must NOT typecheck. This prevents authors from writing browser code
    // that breaks at runtime.
    const cases = [
      `export default async () => window.location.href;`,
      `export default async () => document.title;`,
      `export default async () => localStorage.getItem("x");`,
    ];
    for (const source of cases) {
      const r = await typecheckScript(source);
      expect(r.ok).toBe(false);
    }
  });
});

describe("per-app generated types", () => {
  function createTypedApp() {
    return createApp({
      id: "typed-app-id",
      name: "PM Inbox",
      definition: appDefinition as never,
    });
  }

  test("types declared row columns", async () => {
    const typedApp = await createTypedApp();
    const result = await typecheckScript(`
      import type { ScriptContext } from "swarm-sdk";
      export default async (_args: unknown, ctx: ScriptContext) => {
        const res = await ctx.swarm.app_query({
          appId: ${JSON.stringify(typedApp.id)},
          query: "byStatus",
          params: { status: "open" },
        });
        return res.data.rows?.[0]?.title;
      };
    `);

    expect(result.ok).toBe(true);
  });

  test("rejects misspelled row columns with an identifier diagnostic", async () => {
    const typedApp = await createTypedApp();
    const result = await typecheckScript(`
      import type { ScriptContext } from "swarm-sdk";
      export default async (_args: unknown, ctx: ScriptContext) => {
        const res = await ctx.swarm.app_query({
          appId: ${JSON.stringify(typedApp.id)},
          query: "byStatus",
          params: { status: "open" },
        });
        return res.data.rows?.[0]?.titel;
      };
    `);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.diagnostics.join("\n")).toContain("titel");
  });

  test("keeps the loose fallback overload for dynamic app ids", async () => {
    await createTypedApp();
    const result = await typecheckScript(`
      import type { ScriptContext } from "swarm-sdk";
      export default async (args: { appId: string }, ctx: ScriptContext) =>
        ctx.swarm.app_query({ appId: args.appId, query: "byStatus", params: { status: "closed" } });
    `);

    expect(result.ok).toBe(true);
  });

  test("ignores an unparseable stored definition", async () => {
    await createTypedApp();
    await getDbClient().run(
      `INSERT INTO apps (id, name, description, definition, created_at, updated_at)
         VALUES (?, ?, NULL, ?, ?, ?)`,
      [
        "broken-app-id",
        "Broken App",
        '{"models":"not an object"}',
        "2026-08-06T00:00:00.000Z",
        "2026-08-06T00:00:00.000Z",
      ],
    );

    expect((await typecheckScript("export default async () => ({ ok: true });")).ok).toBe(true);
  });
});

describe("typecheck worker", () => {
  const check = (source: string, big = "export {};") =>
    typecheckWithAmbient({
      source,
      modules: { big },
      checkFile: `import value from "./user-script"; void value;`,
    });
  const job = () => ({
    source: "export default 1;",
    modules: {},
    checkFile: `import value from "./user-script"; void value;`,
    runtimeGlobals: "",
    paths: {},
  });

  test("a large cold check does not freeze the event loop", async () => {
    // About the size of the generated connection types that froze the API.
    const big = Array.from(
      { length: 8_000 },
      (_, i) =>
        `export interface Big${i} { id: string; count: number; next?: Big${(i + 1) % 8_000}; tags: Array<{ key: string; value: number }>; load(args: { id: string; limit?: number }): Promise<Big${i}> }`,
    ).join("\n");
    let last = performance.now();
    let maxGap = 0;
    const tick = () => {
      const now = performance.now();
      maxGap = Math.max(maxGap, now - last);
      last = now;
    };
    const timer = setInterval(tick, 5);
    const start = performance.now();
    const result = await check(
      `import type { Big0 } from "big"; export default 1 as unknown as Big0;`,
      big,
    );
    const wall = performance.now() - start;
    tick();
    clearInterval(timer);

    expect(result).toEqual({ ok: true });
    // Relative to the check itself, so a loaded runner does not flip it. An inline
    // compile blocks for the whole check.
    expect(maxGap).toBeLessThan(wall / 2);
  }, 60_000);

  test("concurrent checks each get their own result", async () => {
    const [bad, good] = await Promise.all([
      check(`const n: number = "one"; export default n;`),
      check("export default 2;"),
    ]);
    expect(bad.ok).toBe(false);
    expect(good).toEqual({ ok: true });
  }, 30_000);

  test("a killed or timed-out worker rejects and the next check succeeds", async () => {
    const killed = compileInWorker(job());
    queueMicrotask(terminateTypecheckWorker);
    await expect(killed).rejects.toThrow("script typecheck worker");

    terminateTypecheckWorker();
    await expect(compileInWorker(job(), { timeoutMs: 1 })).rejects.toThrow("timed out after 1 ms");

    expect(await compileInWorker(job())).toEqual({ ok: true });
  }, 30_000);
});
