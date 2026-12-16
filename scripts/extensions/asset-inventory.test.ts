import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  ABSENT,
  applyExpectations,
  assertLocalApi,
  buildRecord,
  canonicalJson,
  captureInventory,
  compareInventories,
  type Difference,
  findDuplicateIdentities,
  INVENTORY_FORMAT,
  type Inventory,
  InventoryError,
  inventoryKeyId,
  keyedDigest,
  parseExpectations,
  parseInventoryKey,
  REPORT_FORMAT,
} from "./asset-inventory";

const SCRIPT = resolve(import.meta.dir, "asset-inventory.ts");
const KEY_A = Uint8Array.from({ length: 32 }, (_, i) => (i * 11 + 0x80) & 0xff);
const KEY_B = Uint8Array.from({ length: 32 }, (_, i) => (i * 17 + 0x41) & 0xff);
const API_KEY = "synthetic-api-key-test";
const NOW = () => new Date("2026-12-16T00:00:00.000Z");
const OWNED = { extensionId: "ext-1", extensionName: "swarm-core" };

type Obj = Record<string, unknown>;
type ApiOpts = {
  shuffle?: boolean;
  redirect?: string;
  error?: string;
  nonJson?: string;
  badTotal?: number;
};

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});
const omit = (o: Obj, drop: string): Obj =>
  Object.fromEntries(Object.entries(o).filter(([k]) => k !== drop));
const revKeys = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(revKeys)
    : !v || typeof v !== "object"
      ? v
      : Object.fromEntries(
          Object.keys(v as Obj)
            .reverse()
            .map((k) => [k, revKeys((v as Obj)[k])]),
        );
const vis = (id: string, name: string, scope: string): Obj => ({
  id,
  name,
  scope,
  type: "personal",
  isActive: true,
});

function scratchDir(): string {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "inventory-test-"));
  chmodSync(dir, 0o700);
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeKey(dir: string, name: string, data: Uint8Array, mode = 0o600): string {
  const file = join(dir, name);
  writeFileSync(file, data);
  chmodSync(file, mode);
  return file;
}

function makeFixture() {
  const own = { createdByAgentId: "ag-1", managedBy: { ...OWNED, operatorFields: ["isEnabled"] } };
  const rep = { ownerAgentId: "ag-1", createdByAgentId: "ag-2", replaces: OWNED };
  const sk = (id: string, name: string, scope: string, x: Obj = {}): Obj => ({
    id,
    name,
    scope,
    isEnabled: true,
    content: `SENTINEL-${id}`,
    ...x,
  });
  const sh = (
    id: string,
    cron: string | null,
    enabled: boolean,
    ag: string,
    targetType: string,
    wf: string | null,
    sc: string | null,
    x: Obj = {},
  ): Obj => ({
    id,
    name: id,
    enabled,
    cronExpression: cron,
    targetType,
    workflowId: wf,
    scriptName: sc,
    targetAgentId: ag,
    createdByAgentId: ag,
    taskTemplate: `SENTINEL-${id}`,
    ...x,
  });
  const wfNode = { id: "n1", config: { scriptName: "sync", skills: ["deploy"] } };
  const mcp = {
    headers: { authorization: "Bearer SENTINEL-HDR", tenantId: "SENTINEL-TID" },
    env: { apiKey: "SENTINEL-ENV", targetId: "SENTINEL-EID" },
  };
  return {
    version: "2.20.0",
    skills: [
      sk("sk-1", "deploy", "swarm", own),
      sk("sk-2", "deploy", "personal", rep),
      sk("sk-3", "triage", "global"),
    ],
    skillFiles: {
      "sk-1": [
        { id: "sf-1", path: "refs/a.md", content: "SENTINEL-FA" },
        { id: "sf-2", path: "refs/b.md", content: "SENTINEL-FB" },
      ],
    } as Record<string, Obj[]>,
    scripts: [
      { id: "sc-1", name: "sync", scope: "global", source: "SENTINEL-SC1" },
      { id: "sc-2", name: "sync", scope: "agent", scopeId: "ag-1", source: "SENTINEL-SC2" },
    ] as Obj[],
    workflows: [
      {
        id: "wf-1",
        name: "nightly",
        enabled: true,
        createdByAgentId: "ag-1",
        params: {
          targetAgentId: "SENTINEL-PID",
          apiToken: "SENTINEL-PTOK",
          "SENTINEL-INPUT-KEY": { workerId: "ag-1" },
        },
        definition: { nodes: [wfNode] },
      },
    ] as Obj[],
    workflowRuns: { "wf-1": [{ id: "wfr-1", status: "completed" }] } as Record<string, Obj[]>,
    workflowRunSteps: {
      "wfr-1": [{ id: "wfs-1", status: "completed", output: "SENTINEL-WFS" }],
    } as Record<string, Obj[]>,
    schedules: [
      sh("sh-1", "0 2 * * *", true, "ag-1", "workflow", "wf-1", null),
      sh("sh-2", "0 4 * * 1", false, "ag-2", "script", null, "sync"),
      sh("sh-3", null, false, "ag-1", "script", null, "sync", {
        scheduleType: "one_time",
        nextRunAt: null,
        lastRunAt: "2026-12-15T00:00:00.000Z",
      }),
    ],
    extensions: [
      {
        id: "ext-1",
        name: "swarm-core",
        source: "builtin",
        enabled: true,
        version: 1,
        configJson: '{"s":"SENTINEL-EC"}',
      },
    ] as Obj[],
    extDetail: {
      "ext-1": {
        manifest: { name: "swarm-core", description: "SENTINEL-MD" },
        files: { "index.ts": "SENTINEL-EF1", "util.ts": "SENTINEL-EF2" } as
          | Record<string, string>
          | undefined,
        assets: [{ kind: "skill", id: "sk-1", name: "deploy" }] as Obj[] | undefined,
        dependentCopies: [] as Obj[] | undefined,
        versions: [{ id: "ev-1", version: 1, filesJson: '{"a":"SENTINEL-EV"}' }] as Obj[],
        runs: [{ id: "er-1", event: "boot", message: "SENTINEL-ER" }] as Obj[],
      },
    },
    replacedAssets: [
      { extensionName: "swarm-core", kind: "skill", assetId: "sk-2", name: "deploy" },
    ] as Obj[] | null,
    agents: [
      { id: "ag-1", name: "lead", claudeMd: "SENTINEL-AG1" },
      { id: "ag-2", name: "worker", claudeMd: "SENTINEL-AG2" },
    ] as Obj[],
    visibleSkills: {
      "ag-1": {
        signature: "sig-1",
        skills: [vis("sk-1", "deploy", "swarm"), vis("sk-3", "triage", "global")],
      },
      "ag-2": { signature: "sig-2", skills: [vis("sk-1", "deploy", "swarm")] },
    } as Record<string, { signature: string; skills: Obj[] }>,
    agentProfiles: [{ id: "pf-1", name: "coder", revision: 1 }] as Obj[] | null,
    mcpServers: [
      { id: "m-1", name: "docs", scope: "global", ...mcp },
      { id: "m-2", name: "docs", scope: "agent", ownerAgentId: "ag-1" },
    ] as Obj[],
    configs: [
      { id: "c-1", scope: "global", key: "CH", value: "SENTINEL-C1" },
      { id: "c-2", scope: "agent", scopeId: "ag-1", key: "CH", value: "SENTINEL-C2" },
    ] as Obj[],
    tasks: [
      { id: "t-1", status: "completed", source: "system", task: "SENTINEL-T1" },
      { id: "t-2", status: "completed", source: "system", task: "SENTINEL-T2" },
    ] as Obj[],
    scriptRuns: [{ id: "sr-1", status: "completed", source: "return 'SENTINEL-RUN';" }] as Obj[],
    scriptRunJournals: {
      "sr-1": [
        {
          step: 1,
          output: "SENTINEL-SRJ",
          payload: { "SENTINEL-RUNTIME-KEY": { agentId: "ag-1" } },
        },
      ],
    } as Record<string, Obj[]>,
  };
}

type Fixture = ReturnType<typeof makeFixture>;

function startApi(fx: Fixture, opts: ApiOpts = {}) {
  const requests: { method: string; path: string; search: string; auth: string | null }[] = [];
  const list = <T>(xs: T[]) => (opts.shuffle ? [...xs].reverse() : xs);
  const byId = (xs: Obj[], id: string) => xs.find((x) => x.id === id);
  const ok = (body: unknown, status = 200) =>
    new Response(JSON.stringify(opts.shuffle ? revKeys(body) : body), {
      status,
      headers: { "Content-Type": "application/json" },
    });

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      const p = u.pathname;
      requests.push({
        method: req.method,
        path: p,
        search: u.search,
        auth: req.headers.get("authorization"),
      });
      if (opts.redirect === p)
        return new Response(null, { status: 302, headers: { Location: "/nope" } });
      if (opts.error === p) return ok({ error: "boom" }, 500);
      if (opts.nonJson === p) return new Response("<html>err</html>");
      if (p === "/health") return ok({ status: "ok", version: fx.version });

      const q = (k: string, d: number) => Number(u.searchParams.get(k) ?? String(d));
      const full = u.searchParams.get("fields") === "full";
      const [, , res, id, sub, ...rest] = p.split("/").map(decodeURIComponent);
      const slim = (xs: Obj[], drop: string) => list(xs).map((x) => (full ? x : omit(x, drop)));
      const flat: Record<string, () => Response> = {
        "mcp-servers": () => ok({ servers: list(fx.mcpServers) }),
        config: () => ok({ configs: list(fx.configs) }),
        tasks: () => ok({ tasks: slim(fx.tasks, "task"), total: opts.badTotal ?? fx.tasks.length }),
        "approval-requests": () => ok({ approvalRequests: [] }),
      };
      if (res && flat[res]) return flat[res]!();
      if (res === "skills") {
        if (!id) return ok({ skills: slim(fx.skills, "content") });
        if (!sub) return ok(byId(fx.skills, id));
        const files = fx.skillFiles[id] ?? [];
        return rest.length === 0
          ? ok({ files: list(files).map((f) => omit(f, "content")) })
          : ok({ file: files.find((f) => f.path === rest.join("/")) });
      }
      if (res === "scripts") {
        if (!id) return ok({ scripts: list(fx.scripts).map((s) => omit(s, "source")) });
        return sub === "apis" ? ok({ apis: [] }) : ok({ script: byId(fx.scripts, id) });
      }
      if (res === "script-runs") {
        if (id) {
          const run = byId(fx.scriptRuns, id);
          return run ? ok({ run, journal: fx.scriptRunJournals[id] ?? [] }) : ok({}, 404);
        }
        const [limit, offset] = [q("limit", 500), q("offset", 0)];
        const items = fx.scriptRuns.slice(offset, offset + limit);
        return ok({
          runs: list(items).map((run) => omit(run, "source")),
          total: fx.scriptRuns.length,
        });
      }
      if (res === "workflow-runs") {
        const run = Object.values(fx.workflowRuns)
          .flat()
          .find((r) => r.id === id);
        return run
          ? ok({
              run,
              steps: fx.workflowRunSteps[id!] ?? [{ id: `${id}-s1`, output: `SENTINEL-WFS-${id}` }],
              parent: null,
            })
          : ok({}, 404);
      }
      const all = fx.workflowRuns[id ?? ""] ?? [];
      if (res === "workflows") {
        if (!id) return ok(slim(fx.workflows, "definition"));
        if (sub !== "runs") return ok(byId(fx.workflows, id));
        const [limit, offset] = [q("limit", 100), q("offset", 0)];
        const items = all.slice(offset, offset + limit);
        const hasMore = offset + items.length < all.length;
        const page = {
          limit,
          offset,
          total: all.length,
          hasMore,
          nextOffset: offset + items.length,
        };
        return ok({ runs: list(items), page });
      }
      if (res === "schedules") {
        if (id) return ok(byId(fx.schedules, id));
        const hideCompleted = u.searchParams.get("hideCompleted") !== "false";
        const visible = hideCompleted
          ? fx.schedules.filter(
              (s) => !(s.scheduleType === "one_time" && s.enabled === false && s.nextRunAt == null),
            )
          : fx.schedules;
        return ok({ schedules: slim(visible, "taskTemplate") });
      }
      if (res === "extensions") {
        if (id === "replaced-assets")
          return fx.replacedAssets ? ok({ assets: list(fx.replacedAssets) }) : ok({}, 404);
        if (!id) return ok({ extensions: list(fx.extensions) });
        const d = fx.extDetail[id as "ext-1"];
        if (sub === "versions") return ok({ versions: list(d.versions) });
        if (sub === "runs") return ok({ runs: list(d.runs.slice(0, q("limit", 500))) });
        const body: Obj = { extension: byId(fx.extensions, id), ...d };
        if (Array.isArray(d.assets)) body.assets = list(d.assets);
        if (Array.isArray(d.dependentCopies)) body.dependentCopies = list(d.dependentCopies);
        delete body.versions;
        delete body.runs;
        return ok(body);
      }
      if (res === "agents") {
        if (!id) return ok({ agents: list(fx.agents) });
        const v = fx.visibleSkills[id] ?? { signature: "", skills: [] };
        return ok(
          sub === "skills"
            ? { skills: list(v.skills), signature: v.signature }
            : { ...byId(fx.agents, id), tasks: [] },
        );
      }
      if (res === "agent-profiles") {
        return !fx.agentProfiles
          ? ok({}, 404)
          : ok(id ? byId(fx.agentProfiles, id) : { profiles: list(fx.agentProfiles) });
      }
      return ok({}, 404);
    },
  });
  cleanups.push(() => server.stop(true));
  return { origin: `http://127.0.0.1:${server.port}`, requests };
}

async function runCli(args: string[], dir: string, env: Record<string, string> = {}) {
  const proc = Bun.spawn(["bun", "--no-env-file", SCRIPT, ...args], {
    env: { PATH: process.env.PATH ?? "", HOME: join(dir, "h"), TMPDIR: join(dir, "t"), ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

const capture = async (fx: Fixture, opts?: ApiOpts, key = KEY_A) => {
  const api = startApi(fx, opts);
  const inv = await captureInventory({
    api: api.origin,
    apiKey: API_KEY,
    key,
    label: "t",
    now: NOW,
  });
  return { inv, api };
};

describe("keys, digests, and loopback guard", () => {
  test("parses raw/hex/base64 32-byte keys, binds HMAC digests, and restricts --api to loopback", () => {
    const hex = Buffer.from(KEY_A).toString("hex");
    const b64 = Buffer.from(KEY_A).toString("base64");
    const b = (s: string) => Buffer.from(s);
    for (const v of [KEY_A, b(hex), b(`${hex}\n`), b(b64), b(`${b64}\n`)]) {
      expect(parseInventoryKey(v)).toEqual(KEY_A);
    }
    for (const bad of [
      new Uint8Array(31),
      new Uint8Array(33),
      b(hex.slice(0, 63)),
      b("zz".repeat(32)),
    ]) {
      expect(() => parseInventoryKey(bad)).toThrow(InventoryError);
    }
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
    const d = keyedDigest(KEY_A, { b: "x", a: [1, 2] });
    expect(d).toMatch(/^hmac-sha256:[0-9a-f]{64}$/);
    expect(d).toBe(keyedDigest(KEY_A, { a: [1, 2], b: "x" }));
    expect(d).not.toBe(keyedDigest(KEY_A, { a: [2, 1], b: "x" }));
    expect(d).not.toBe(keyedDigest(KEY_A, { a: "x", b: [1, 2] }));
    expect(d).not.toBe(keyedDigest(KEY_B, { a: [1, 2], b: "x" }));
    expect(inventoryKeyId(KEY_A)).not.toBe(inventoryKeyId(KEY_B));
    expect(inventoryKeyId(KEY_A)).not.toContain(hex);
    expect(assertLocalApi("http://127.0.0.1:3013").origin).toBe("http://127.0.0.1:3013");
    expect(assertLocalApi("http://[::1]:3013").origin).toBe("http://[::1]:3013");
    const badApis =
      "https://127.0.0.1:3013 http://example.com:3013 http://127.0.0.1 http://127.0.0.1:3013/api http://u:p@127.0.0.1:3013";
    for (const bad of badApis.split(" ")) expect(() => assertLocalApi(bad)).toThrow(InventoryError);
  });
});

describe("read-only capture, coverage, reordering, and leak resistance", () => {
  test("GET-only capture covers scopes, files, visibility, refs, paging, full tasks, hidden schedules, absent routes/nested lists, and zero leaks", async () => {
    const fx = makeFixture();
    const ids = (n: number, p: string) =>
      Array.from({ length: n }, (_, i) => ({ id: `${p}-${i}` }));
    fx.workflowRuns["wf-1"] = ids(105, "wfr");
    Object.assign(fx.workflows[0]!, {
      status: "a\nSENTINEL-NL",
      type: `SENTINEL-${"x".repeat(205)}`,
      apiKeyName: "SENTINEL-AKN",
      credentialId: "SENTINEL-CID",
      password: "SENTINEL-PW",
      nested: { secretId: "SENTINEL-NSID" },
    });
    const { inv, api } = await capture(fx);

    expect(api.requests.length).toBeGreaterThan(10);
    expect(api.requests.every((r) => r.method === "GET")).toBe(true);
    const authed = api.requests.filter((r) => r.path !== "/health");
    expect(authed.every((r) => r.auth === `Bearer ${API_KEY}`)).toBe(true);
    expect(
      api.requests.some(
        (r) =>
          r.path === "/api/schedules" &&
          new URLSearchParams(r.search).get("hideCompleted") === "false",
      ),
    ).toBe(true);
    expect(
      api.requests.some(
        (r) => r.path === "/api/tasks" && new URLSearchParams(r.search).get("fields") === "full",
      ),
    ).toBe(true);
    const hiddenByDefault = (await (
      await fetch(`${api.origin}/api/schedules`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      })
    ).json()) as { schedules: Obj[] };
    expect(hiddenByDefault.schedules.some((s) => s.id === "sh-3")).toBe(false);
    expect([inv.format, inv.keyId, inv.coverage.truncated]).toEqual([
      INVENTORY_FORMAT,
      inventoryKeyId(KEY_A),
      [],
    ]);

    const json = JSON.stringify(inv);
    const keyHex = Buffer.from(KEY_A).toString("hex");
    const keyB64 = Buffer.from(KEY_A).toString("base64");
    for (const s of ["SENTINEL-", API_KEY, keyHex, keyB64]) expect(json).not.toContain(s);
    const byKey = new Map(inv.records.map((r) => [`${r.kind}:${r.id}`, r]));
    const scoped: Record<string, string> = {
      "skill:sk-1": "skill|swarm|-|deploy",
      "skill:sk-2": "skill|personal|ag-1|deploy",
      "script:sc-1": "script|global|-|sync",
      "script:sc-2": "script|agent|ag-1|sync",
      "mcp-server:m-1": "mcp-server|global|-|docs",
      "mcp-server:m-2": "mcp-server|agent|ag-1|docs",
      "config:c-1": "config|global|-|CH",
      "config:c-2": "config|agent|ag-1|CH",
    };
    for (const [k, id] of Object.entries(scoped)) expect(byKey.get(k)?.identity).toBe(id);

    expect(byKey.get("schedule:sh-3")?.plain.scheduleType).toBe("one_time");
    expect(byKey.get("task:t-1")?.digests.task).toMatch(/^hmac-sha256:/);
    expect(byKey.get("workflow-run:wfr-0")?.digests.steps).toMatch(/^hmac-sha256:/);
    expect(byKey.get("script-run:sr-1")?.digests.journal).toMatch(/^hmac-sha256:/);
    expect(byKey.get("script-run:sr-1")?.digests.source).toMatch(/^hmac-sha256:/);
    expect(byKey.get("skill-file:sk-1/refs/a.md")?.digests.content).toMatch(/^hmac-sha256:/);
    expect(byKey.get("extension-file:ext-1/index.ts")?.digests.content).toMatch(/^hmac-sha256:/);
    expect(byKey.get("agent-visible-skills:ag-1")?.plain).toEqual({
      agentName: "lead",
      count: 2,
      serverSignature: "sig-1",
      skills: ["deploy=sk-1", "triage=sk-3"],
    });
    const wf = byKey.get("workflow:wf-1")!;
    for (const k of ["status", "type", "apiKeyName", "credentialId", "password", "params"]) {
      expect(wf.plain[k]).toBeUndefined();
      expect(wf.digests[k]).toMatch(/^hmac-sha256:/);
    }
    expect(wf.refs).toContain("definition.nodes[0].config.scriptName=sync");
    expect(
      wf.refs.some((r) => /^definition\.nodes\[0\]\.config\.skills\[0\]=hmac-sha256:/.test(r)),
    ).toBe(true);
    expect(wf.refs.some((r) => /^params\.targetAgentId=hmac-sha256:/.test(r))).toBe(true);
    expect(wf.refs.some((r) => /apiToken|secretId|SENTINEL/.test(r))).toBe(false);
    expect(byKey.get("mcp-server:m-1")?.refs).toEqual([]);
    expect(inv.records.filter((r) => r.kind === "workflow-run")).toHaveLength(105);

    const oldFx = makeFixture();
    oldFx.version = "2.19.4";
    oldFx.agentProfiles = null;
    oldFx.replacedAssets = null;
    delete oldFx.extDetail["ext-1"].files;
    delete oldFx.extDetail["ext-1"].assets;
    delete oldFx.extDetail["ext-1"].dependentCopies;
    const { inv: oldInv } = await capture(oldFx);
    for (const route of [
      "/api/agent-profiles",
      "/api/extensions/replaced-assets",
      "/api/extensions/{id}#files",
      "/api/extensions/{id}#assets",
      "/api/extensions/{id}#dependentCopies",
    ]) {
      expect(oldInv.coverage.routes[route]?.status, route).toBe("absent");
    }
    for (const field of ["assets", "dependentCopies", "files"]) {
      expect(oldInv.coverage.limits).toContain(
        `GET /api/extensions/{id} returns no ${field} on this API.`,
      );
    }
    const { inv: curInv } = await capture(makeFixture());
    const covDiffs = compareInventories(oldInv, curInv);
    for (const field of ["assets", "dependentCopies", "files"]) {
      expect(covDiffs).toContainEqual({
        kind: "coverage",
        id: `/api/extensions/{id}#${field}`,
        identity: `coverage|-|-|/api/extensions/{id}#${field}`,
        change: "changed",
        field: "status",
        before: "absent",
        after: "ok",
      });
    }
  });

  test("stable reordering of API lists and JSON keys yields zero differences", async () => {
    const { inv: a } = await capture(makeFixture(), { shuffle: false });
    const { inv: b } = await capture(makeFixture(), { shuffle: true });
    expect(compareInventories(a, b)).toEqual([]);
  });

  test("truncation guard marks 500 extension runs, fails comparison, and rejects rules", async () => {
    const makeRuns = (start: number) =>
      Array.from({ length: 500 }, (_, i) => ({ id: `er-${start + i}` }));
    const fxA = makeFixture();
    fxA.extDetail["ext-1"].runs = makeRuns(0);
    const fxB = makeFixture();
    fxB.extDetail["ext-1"].runs = makeRuns(1);
    const [{ inv: invA }, { inv: invB }] = await Promise.all([capture(fxA), capture(fxB)]);

    const prefix = "extension-run|-|ext-1|";
    expect(invA.coverage.truncated).toEqual([prefix]);
    const expected = (["before", "after"] as const).map((side) => ({
      kind: "coverage-truncated",
      id: prefix,
      identity: prefix,
      change: "truncated" as const,
      side,
    }));
    expect(compareInventories(invA, invA)).toEqual(expected);
    expect(compareInventories(invA, invB)).toEqual(expected);
    expect(() =>
      parseExpectations([
        { kind: "coverage-truncated", id: prefix, change: "truncated", side: "after", reason: "x" },
      ]),
    ).toThrow(InventoryError);

    const dir = scratchDir();
    const t = join(dir, "trunc.json");
    const witness = join(dir, "run-ids.json");
    const keyFile = join(dir, "key");
    writeFileSync(keyFile, KEY_A, { mode: 0o600 });
    const check = (api: string, out: string) =>
      runCli(["--api", api, "--out", join(dir, out), "--extension-run-ids", witness], dir, {
        SWARM_API_KEY: API_KEY,
        ASSET_INVENTORY_KEY_FILE: keyFile,
      });
    const ids = Object.fromEntries(makeRuns(0).map(({ id }) => [id, "ext-1"]));
    writeFileSync(witness, JSON.stringify(ids));
    const apiA = startApi(fxA);
    expect((await check(apiA.origin, "verified.json")).exitCode).toBe(0);
    const verified = JSON.parse(readFileSync(join(dir, "verified.json"), "utf8"));
    expect(verified.coverage.truncated).toEqual([]);
    expect(compareInventories(verified, verified)).toEqual([]);
    expect((await check(startApi(fxB).origin, "shifted.json")).exitCode).toBe(3);
    writeFileSync(witness, JSON.stringify({ ...ids, "er-500": "ext-1" }));
    expect((await check(apiA.origin, "incomplete.json")).exitCode).toBe(3);

    writeFileSync(t, JSON.stringify(invA));
    const cmp = await runCli(["--before", t, "--after", t], dir);
    expect([cmp.exitCode, JSON.parse(cmp.stdout.trim()).unexplained]).toEqual([1, 2]);
  });
});

describe("diffs: swaps with identical counts, duplicates, and expectations", () => {
  test("detects swaps across content, files, visibility, schedule targets/crons, tasks, refs, scopes, ownership, callers, and hidden schedule removal", async () => {
    const { inv: before } = await capture(makeFixture());
    const fx = makeFixture();
    [fx.skills[0]!.content, fx.skills[1]!.content] = [fx.skills[1]!.content, fx.skills[0]!.content];
    [fx.scripts[0]!.source, fx.scripts[1]!.source] = [fx.scripts[1]!.source, fx.scripts[0]!.source];
    [fx.tasks[0]!.task, fx.tasks[1]!.task] = [fx.tasks[1]!.task, fx.tasks[0]!.task];
    const [f1, f2] = fx.skillFiles["sk-1"]!;
    [f1!.content, f2!.content] = [f2!.content, f1!.content];
    const ef = fx.extDetail["ext-1"].files!;
    [ef["index.ts"], ef["util.ts"]] = [ef["util.ts"]!, ef["index.ts"]!];
    fx.visibleSkills["ag-1"]!.skills = [
      vis("sk-2", "deploy", "personal"),
      vis("sk-3", "triage", "global"),
    ];
    fx.visibleSkills["ag-2"]!.skills = [vis("sk-3", "triage", "global")];
    const [s1, s2] = fx.schedules;
    for (const k of ["cronExpression", "targetType", "workflowId", "scriptName", "targetAgentId"]) {
      [s1![k], s2![k]] = [s2![k], s1![k]];
    }
    (((fx.workflows[0]!.definition as Obj).nodes as Obj[])[0]!.config as Obj).scriptName = "other";
    Object.assign(fx.scripts[0]!, { scope: "agent", scopeId: "ag-2" });
    Object.assign(fx.skills[0]!, { managedBy: null, replaces: OWNED });
    fx.schedules[1]!.createdByAgentId = "ag-1";

    const { inv: after } = await capture(fx);
    expect(after.records).toHaveLength(before.records.length);
    const diffs = compareInventories(before, after);
    const seen = new Set(diffs.map((d) => `${d.kind}:${d.id}:${d.field}`));
    const hits =
      "skill:sk-1:digests.content skill:sk-2:digests.content script:sc-1:digests.source script:sc-2:digests.source " +
      "task:t-1:digests.task task:t-2:digests.task " +
      "skill-file:sk-1/refs/a.md:digests.content skill-file:sk-1/refs/b.md:digests.content " +
      "extension-file:ext-1/index.ts:digests.content extension-file:ext-1/util.ts:digests.content " +
      "agent-visible-skills:ag-1:plain.skills agent-visible-skills:ag-2:plain.skills " +
      "schedule:sh-1:plain.cronExpression schedule:sh-1:plain.workflowId schedule:sh-2:plain.scriptName schedule:sh-2:plain.targetAgentId " +
      "workflow:wf-1:refs script:sc-1:identity skill:sk-1:plain.replaces.extensionId schedule:sh-2:plain.createdByAgentId";
    for (const hit of hits.split(" ")) expect(seen.has(hit), hit).toBe(true);
    const rep = diffs.find((d) => d.id === "sk-1" && d.field === "plain.replaces.extensionId");
    expect(rep).toMatchObject({ before: ABSENT, after: "ext-1" });

    const fxRemoved = makeFixture();
    fxRemoved.schedules = fxRemoved.schedules.filter((s) => s.id !== "sh-3");
    const { inv: afterRemoved } = await capture(fxRemoved);
    const sh3 = before.records.find((r) => r.kind === "schedule" && r.id === "sh-3")!;
    const remDiffs = compareInventories(before, afterRemoved);
    expect(remDiffs).toEqual([
      { kind: "schedule", id: "sh-3", identity: sh3.identity, change: "removed", before: sh3 },
    ]);
    expect(Object.hasOwn(remDiffs[0]!, "after")).toBe(false);
    expect(JSON.stringify(sh3)).not.toContain("SENTINEL-");
  });

  test("handles rebuilt IDs with field changes, full add/remove records, swapped new records, null vs absent, duplicates, and rule validation", () => {
    const wrap = (records: Inventory["records"]): Inventory => ({
      format: INVENTORY_FORMAT,
      label: "s",
      capturedAt: NOW().toISOString(),
      keyId: inventoryKeyId(KEY_A),
      server: { origin: "http://127.0.0.1:1", version: "2.20.0" },
      coverage: { routes: {}, limits: [], truncated: [] },
      records,
    });
    const rec = (id: string, name: string, extra: Obj = {}) =>
      buildRecord(
        KEY_A,
        "script",
        { id, name, scope: "global", ...extra },
        { id, scope: "global", name },
      );
    const [a, renamed, newId] = [rec("id-1", "alpha"), rec("id-1", "beta"), rec("id-2", "alpha")];
    const [alpha, beta] = ["script|global|-|alpha", "script|global|-|beta"];
    const mk = (change: Difference["change"], x: Partial<Difference> = {}): Difference => ({
      kind: "script",
      id: "id-1",
      identity: alpha,
      change,
      ...x,
    });

    expect(compareInventories(wrap([a]), wrap([renamed]))).toContainEqual(
      mk("changed", { identity: beta, field: "identity", before: alpha, after: beta }),
    );

    const shBefore = buildRecord(
      KEY_A,
      "schedule",
      { id: "sh-1", name: "nightly", cronExpression: "0 2 * * *" },
      { id: "sh-1", name: "nightly" },
    );
    const shAfter = buildRecord(
      KEY_A,
      "schedule",
      { id: "sh-9", name: "nightly", cronExpression: "0 3 * * *" },
      { id: "sh-9", name: "nightly" },
    );
    expect(compareInventories(wrap([shBefore]), wrap([shAfter]))).toEqual([
      {
        kind: "schedule",
        id: "sh-9",
        identity: "schedule|-|-|nightly",
        change: "changed",
        field: "id",
        before: "sh-1",
        after: "sh-9",
      },
      {
        kind: "schedule",
        id: "sh-9",
        identity: "schedule|-|-|nightly",
        change: "changed",
        field: "plain.cronExpression",
        before: "0 2 * * *",
        after: "0 3 * * *",
      },
      {
        kind: "schedule",
        id: "sh-9",
        identity: "schedule|-|-|nightly",
        change: "changed",
        field: "plain.id",
        before: "sh-1",
        after: "sh-9",
      },
    ]);

    expect(findDuplicateIdentities([a, newId])).toEqual([
      { kind: "script", identity: alpha, ids: ["id-1", "id-2"] },
    ]);
    expect(compareInventories(wrap([a]), wrap([a, newId]))).toContainEqual(
      mk("duplicate-identity", { id: "id-1,id-2", side: "after" }),
    );
    expect(() => compareInventories(wrap([a, a]), wrap([a]))).toThrow(InventoryError);

    const addedGood = rec("sc-9", "extra", { source: "SENTINEL-GOOD" });
    const addedSwap = rec("sc-9", "extra", { source: "SENTINEL-SWAP" });
    const addDiffs = compareInventories(wrap([a]), wrap([a, addedGood]));
    const swapDiffs = compareInventories(wrap([a]), wrap([a, addedSwap]));
    const remDiffs = compareInventories(wrap([a, addedGood]), wrap([a]));
    expect(addDiffs).toEqual([
      {
        kind: "script",
        id: "sc-9",
        identity: addedGood.identity,
        change: "added",
        after: addedGood,
      },
    ]);
    expect(remDiffs).toEqual([
      {
        kind: "script",
        id: "sc-9",
        identity: addedGood.identity,
        change: "removed",
        before: addedGood,
      },
    ]);
    expect([Object.hasOwn(addDiffs[0]!, "before"), Object.hasOwn(remDiffs[0]!, "after")]).toEqual([
      false,
      false,
    ]);
    expect(JSON.stringify(addDiffs)).not.toContain("SENTINEL-");

    const pinAdded = parseExpectations([
      {
        kind: "script",
        identity: addedGood.identity,
        change: "added",
        after: addedGood,
        reason: "pin",
      },
    ]);
    const matchedAdd = applyExpectations(addDiffs, pinAdded);
    const swappedAdd = applyExpectations(swapDiffs, pinAdded);
    expect([
      matchedAdd.explained.length,
      matchedAdd.unexplained.length,
      matchedAdd.unusedRules.length,
    ]).toEqual([1, 0, 0]);
    expect([
      swappedAdd.explained.length,
      swappedAdd.unexplained.length,
      swappedAdd.unusedRules.length,
    ]).toEqual([0, 1, 1]);

    const nullRec = rec("id-1", "alpha", { ownerAgentId: null });
    const valRec = rec("id-1", "alpha", { ownerAgentId: "ag-1" });
    expect(compareInventories(wrap([a]), wrap([nullRec]))).toEqual([
      mk("changed", { field: "plain.ownerAgentId", before: ABSENT, after: null }),
    ]);
    const addedFieldDiff = compareInventories(wrap([a]), wrap([valRec]));
    const nullForAbsent = applyExpectations(
      addedFieldDiff,
      parseExpectations([
        {
          kind: "script",
          id: "id-1",
          change: "changed",
          field: "plain.ownerAgentId",
          before: null,
          after: "ag-1",
          reason: "wrong",
        },
      ]),
    );
    const exactAbsent = applyExpectations(
      addedFieldDiff,
      parseExpectations([
        {
          kind: "script",
          id: "id-1",
          change: "changed",
          field: "plain.ownerAgentId",
          before: ABSENT,
          after: "ag-1",
          reason: "exact",
        },
      ]),
    );
    expect([nullForAbsent.explained.length, nullForAbsent.unexplained.length]).toEqual([0, 1]);
    expect([exactAbsent.explained.length, exactAbsent.unexplained.length]).toEqual([1, 0]);
    const nullBeforeAdd = applyExpectations(
      addDiffs,
      parseExpectations([
        {
          kind: "script",
          id: "sc-9",
          change: "added",
          before: null,
          after: addedGood,
          reason: "bad",
        },
      ]),
    );
    const nullAfterRem = applyExpectations(
      remDiffs,
      parseExpectations([
        {
          kind: "script",
          id: "sc-9",
          change: "removed",
          before: addedGood,
          after: null,
          reason: "bad",
        },
      ]),
    );
    expect([nullBeforeAdd.unexplained.length, nullAfterRem.unexplained.length]).toEqual([1, 1]);

    for (const invalid of [
      { kind: "script", change: "changed", field: "plain.isEnabled", reason: "no id/identity" },
      { kind: "script", id: "sc-1", change: "changed", reason: "wildcard" },
      {
        kind: "script",
        id: "sc-1",
        change: "changed",
        field: "plain.name",
        before: "a",
        reason: "missing after",
      },
      {
        kind: "script",
        id: "sc-1",
        change: "changed",
        field: "plain.name",
        after: "a",
        reason: "missing before",
      },
      {
        kind: "script",
        id: "sc-1",
        change: "changed",
        before: null,
        after: null,
        reason: "missing field",
      },
      { kind: "script", id: "sc-1,sc-2", change: "duplicate-identity", reason: "missing side" },
      { kind: "script", id: "", change: "changed", reason: "empty id" },
      { kind: "script", identity: " ", change: "changed", reason: "empty identity" },
      { kind: "script", id: "sc-9", change: "added", after: null, reason: "null record" },
      { kind: "script", id: "sc-9", change: "removed", before: null, reason: "null record" },
      { kind: "workflow", change: "added", after: addedGood, reason: "opt", optional: true },
      { kind: "script", id: "sc-9", change: "added", reason: "missing after" },
      { kind: "script", id: "sc-9", change: "added", reason: "opt", optional: true },
      { kind: "script", identity: alpha, change: "removed", reason: "missing before" },
      { kind: "script", identity: alpha, change: "removed", reason: "opt", optional: true },
    ]) {
      expect(() => parseExpectations([invalid])).toThrow(InventoryError);
    }

    const diff = mk("changed", { field: "plain.isEnabled", before: true, after: false });
    const rule = {
      kind: "script",
      id: "id-1",
      change: "changed" as const,
      field: "plain.isEnabled",
      before: true,
    };
    const opt = {
      kind: "workflow",
      id: "wf-opt",
      change: "added" as const,
      after: addedGood,
      reason: "opt",
      optional: true,
    };
    const bad = applyExpectations(
      [diff],
      parseExpectations([{ ...rule, after: true, reason: "bad" }]),
    );
    const ok = applyExpectations(
      [diff],
      parseExpectations([{ ...rule, after: false, reason: "ok" }, opt]),
    );
    expect([bad.explained.length, bad.unexplained.length, bad.unusedRules.length]).toEqual([
      0, 1, 1,
    ]);
    expect([ok.explained.length, ok.unexplained.length, ok.unusedRules.length]).toEqual([1, 0, 0]);
  });
});

describe("CLI exit statuses, 0600 exclusive files, key mismatch, and capture errors", () => {
  test("enforces exit 0/1/2/3 across capture, compare, expectations, 0600 files, keys, and HTTP failures", async () => {
    const dir = scratchDir();
    const f = (n: string) => join(dir, n);
    const wj = (p: string, v: unknown) => writeFileSync(p, JSON.stringify(v));
    const cli = (args: string[], env: Record<string, string> = {}) => runCli(args, dir, env);
    const exit = async (args: string[], env: Record<string, string> = {}) =>
      (await cli(args, env)).exitCode;
    const keyA = writeKey(dir, "a.key", KEY_A);
    const keyB = writeKey(dir, "b.key", KEY_B);
    const keyEnv = (k: string) => ({ SWARM_API_KEY: API_KEY, ASSET_INVENTORY_KEY_FILE: k });
    const envA = keyEnv(keyA);

    const apiA = startApi(makeFixture());
    const fxB = makeFixture();
    fxB.schedules[1]!.enabled = true;
    const apiB = startApi(fxB);
    const [a, a2, b, kb, rep] = ["a", "a2", "b", "kb", "r"].map((n) => f(`${n}.json`)) as string[];
    const pair = ["--before", a!, "--after", b!];

    const capA = await cli(["--api", apiA.origin, "--out", a!, "--label", "A"], envA);
    expect([capA.exitCode, capA.stderr, statSync(a!).mode & 0o777]).toEqual([0, "", 0o600]);
    expect(JSON.parse(capA.stdout.trim()).mode).toBe("capture");
    expect(capA.stdout).not.toContain("SENTINEL-");
    expect(capA.stdout).not.toContain(API_KEY);
    expect(await exit(["--api", apiA.origin, "--out", a2!], envA)).toBe(0);
    expect(await exit(["--api", apiB.origin, "--out", b!], envA)).toBe(0);
    expect(await exit(["--api", apiA.origin, "--out", kb!], keyEnv(keyB))).toBe(0);

    const loose = writeKey(dir, "l.key", KEY_A, 0o644);
    expect(await exit(["--api", apiA.origin, "--out", a!], envA)).toBe(2);
    expect(await exit(["--api", apiA.origin, "--out", f("l.json")], keyEnv(loose))).toBe(2);
    expect(
      await exit(["--api", apiA.origin, "--out", f("p.json")], {
        ...envA,
        HTTP_PROXY: "http://127.0.0.1:9",
      }),
    ).toBe(2);
    expect(await exit(["--before", a!, "--after", kb!])).toBe(2);
    expect(await exit(["--before", a!, "--after", a2!], { ASSET_INVENTORY_KEY_FILE: keyB })).toBe(
      2,
    );

    const cmpFail = await cli([...pair, "--report", rep!], { ASSET_INVENTORY_KEY_FILE: keyA });
    expect([cmpFail.exitCode, JSON.parse(cmpFail.stdout.trim()).unexplained]).toEqual([1, 1]);
    expect(statSync(rep!).mode & 0o777).toBe(0o600);
    const reportRaw = readFileSync(rep!, "utf8");
    expect(JSON.parse(reportRaw).format).toBe(REPORT_FORMAT);
    expect(reportRaw + cmpFail.stdout + cmpFail.stderr).not.toContain("SENTINEL-");
    expect(cmpFail.stderr).not.toContain("sh-2");
    expect(await exit([...pair, "--report", rep!])).toBe(2);

    const optRec = buildRecord(
      KEY_A,
      "skill",
      { id: "sk-opt", name: "opt" },
      { id: "sk-opt", name: "opt" },
    );
    const rule = {
      kind: "schedule",
      id: "sh-2",
      change: "changed",
      field: "plain.enabled",
      before: false,
      after: true,
      reason: "ok",
    };
    wj(f("ok.json"), [
      rule,
      {
        kind: "skill",
        id: "sk-opt",
        change: "added",
        after: optRec,
        reason: "opt",
        optional: true,
      },
    ]);
    expect(await exit([...pair, "--expect", f("ok.json")])).toBe(0);
    wj(f("bad.json"), [
      rule,
      { kind: "skill", id: "none", change: "removed", before: optRec, reason: "req" },
    ]);
    const cmpUnused = await cli([...pair, "--expect", f("bad.json")]);
    expect([cmpUnused.exitCode, JSON.parse(cmpUnused.stdout.trim()).unusedRules]).toEqual([1, 1]);
    for (const [i, invalid] of [
      { kind: "skill", change: "added", after: optRec, reason: "opt", optional: true },
      { kind: "skill", id: "sk-opt", change: "added", reason: "opt", optional: true },
      { kind: "skill", id: "none", change: "removed", reason: "req" },
    ].entries()) {
      wj(f(`inv-${i}.json`), [rule, invalid]);
      expect(await exit([...pair, "--expect", f(`inv-${i}.json`)])).toBe(2);
    }

    const redirApi = startApi(makeFixture(), { redirect: "/api/skills" });
    expect(await exit(["--api", redirApi.origin, "--out", f("rd.json")], envA)).toBe(3);
    expect(redirApi.requests.some((r) => r.path === "/nope")).toBe(false);
    const badOpts = [{ error: "/api/scripts" }, { nonJson: "/api/schedules" }, { badTotal: 99 }];
    for (const [i, opts] of badOpts.entries()) {
      const api = startApi(makeFixture(), opts);
      expect(await exit(["--api", api.origin, "--out", f(`err-${i}.json`)], envA)).toBe(3);
    }
  });
});
