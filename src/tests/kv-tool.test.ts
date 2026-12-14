/**
 * KV MCP tools — unit-level coverage. Registers each tool against a fresh
 * McpServer, pulls handlers out of the SDK registry, invokes them with a
 * stubbed `requestInfo` (mirrors create-page-tool.test.ts).
 *
 * Verifies:
 *   - kv-set / kv-get round-trip on the auto-resolved agent namespace
 *   - kv-incr atomicity + 'integer' coercion
 *   - kv-list shape (entries, total, namespace)
 *   - kv-delete returns deleted flag
 *   - cross-agent write 403 (lead bypass tested too)
 *   - missing namespace + no agent header → structured error
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { closeDb, createAgent, getDbClient, initDb } from "../be/db";
import { summarizeKvShape } from "../kv-view";
import {
  registerKvDeleteTool,
  registerKvGetTool,
  registerKvIncrTool,
  registerKvListTool,
  registerKvSetTool,
} from "../tools/kv";
import {
  finalizeSwarmToolResult,
  MCP_RESULT_WIRE_LIMIT_BYTES,
  mcpOverflowNamespace,
  wireChannelBytes,
} from "../tools/utils";

const TEST_DB_PATH = "./test-kv-tool.sqlite";

type RegisteredTool = {
  handler: (args: unknown, extra: unknown) => Promise<unknown>;
};

function buildServer() {
  const server = new McpServer({ name: "kv-tool-test", version: "1.0.0" });
  registerKvGetTool(server);
  registerKvSetTool(server);
  registerKvDeleteTool(server);
  registerKvIncrTool(server);
  registerKvListTool(server);
  const registered = (server as unknown as { _registeredTools: Record<string, RegisteredTool> })
    ._registeredTools;
  return {
    get: registered["kv-get"]!,
    set: registered["kv-set"]!,
    del: registered["kv-delete"]!,
    incr: registered["kv-incr"]!,
    list: registered["kv-list"]!,
  };
}

function meta(agentId: string | undefined, sourceTaskId?: string) {
  const headers: Record<string, string> = {};
  if (agentId !== undefined) headers["x-agent-id"] = agentId;
  if (sourceTaskId !== undefined) headers["x-source-task-id"] = sourceTaskId;
  return { sessionId: "s1", requestInfo: { headers } };
}

type StructuredResult<T> = { structuredContent: T };

let agentA: string;
let agentB: string;
let lead: string;

beforeAll(async () => {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(`${TEST_DB_PATH}${suffix}`);
    } catch {}
  }
  initDb(TEST_DB_PATH);
  const a = await createAgent({ name: "kv-tool-a", isLead: false, status: "idle" });
  const b = await createAgent({ name: "kv-tool-b", isLead: false, status: "idle" });
  const l = await createAgent({ name: "kv-tool-lead", isLead: true, status: "idle" });
  agentA = a.id;
  agentB = b.id;
  lead = l.id;
});

afterAll(async () => {
  closeDb();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(`${TEST_DB_PATH}${suffix}`);
    } catch {}
  }
});

beforeEach(async () => {
  await getDbClient().run("DELETE FROM kv_entries");
});

describe("kv MCP tools", () => {
  test("kv-set + kv-get round-trip on agent namespace", async () => {
    const tools = buildServer();
    const setRes = (await tools.set.handler(
      { key: "k1", value: { hello: "world" } },
      meta(agentA),
    )) as StructuredResult<{
      success: boolean;
      namespace: string;
      entry: { value: unknown; valueType: string };
    }>;
    expect(setRes.structuredContent.success).toBe(true);
    expect(setRes.structuredContent.namespace).toBe(`task:agent:${agentA}`);
    expect(setRes.structuredContent.entry.value).toEqual({ hello: "world" });

    const getRes = (await tools.get.handler({ key: "k1" }, meta(agentA))) as StructuredResult<{
      success: boolean;
      entry: { value: unknown } | null;
    }>;
    expect(getRes.structuredContent.success).toBe(true);
    expect(getRes.structuredContent.entry?.value).toEqual({ hello: "world" });
  });

  test.each([
    "heartbeat-checklist",
  ])("kv-set refuses reserved heartbeat receipts even for lead (%s)", async (namespace) => {
    const result = (await buildServer().set.handler(
      { namespace, key: "checklist-id", value: ["forged-id"] },
      meta(lead),
    )) as StructuredResult<{ success: boolean; message: string }>;
    expect(result.structuredContent.success).toBe(false);
    expect(result.structuredContent.message).toContain("reserved for heartbeat checklist receipts");
    expect(
      await getDbClient().get("SELECT key FROM kv_entries WHERE namespace = ?", [namespace]),
    ).toBeNull();
  });

  test("kv-get, kv-list, and kv-set refuse the private session-labels namespace, even for lead", async () => {
    const namespace = "session-labels";
    const key = "shared/slack/d0private1/";
    await getDbClient().run(
      `INSERT INTO kv_entries (namespace, key, value, value_type, created_at, updated_at)
       VALUES (?, ?, 'DM · Lena', 'string', 0, 0)`,
      [namespace, key],
    );
    const tools = buildServer();
    for (const result of [
      await tools.get.handler({ namespace, key }, meta(lead)),
      await tools.list.handler({ namespace }, meta(lead)),
      await tools.set.handler({ namespace, key, value: "forged" }, meta(lead)),
    ] as StructuredResult<{ success: boolean; message: string }>[]) {
      expect(result.structuredContent.success).toBe(false);
      expect(result.structuredContent.message).toContain("reserved for session source labels");
    }
    expect(
      await getDbClient().get("SELECT value FROM kv_entries WHERE namespace = ? AND key = ?", [
        namespace,
        key,
      ]),
    ).toEqual({ value: "DM · Lena" });
  });

  test("overflow retrieval hint round-trips for its owner and rejects another agent", async () => {
    const tools = buildServer();
    const blob = "private-result:".concat("x".repeat(30_000));
    const spill = await finalizeSwarmToolResult(
      "private-tool",
      { ok: true, message: "Large result.", data: { blob } },
      { agentId: agentA },
    );
    const truncation = (
      spill.structuredContent as {
        truncation: { fullValueAt: string; retrieval: string };
      }
    ).truncation;
    const namespace = mcpOverflowNamespace(agentA);
    const key = truncation.fullValueAt.replace(`kv://${namespace}/`, "");

    expect(truncation.retrieval).toContain(`"namespace":"${namespace}"`);
    // kv-get is spill-exempt: the owner gets the WHOLE stored value back in
    // one read — no recursive truncation pointer — plus the big-value nudge.
    const ownerRead = (await tools.get.handler(
      { key, namespace },
      meta(agentA),
    )) as StructuredResult<{
      success: boolean;
      entry: { value: string };
      nudge?: string;
    }>;
    expect(ownerRead.structuredContent.success).toBe(true);
    expect(ownerRead.structuredContent.entry.value).toContain('"private-result:');
    expect(ownerRead.structuredContent.entry.value.length).toBeGreaterThan(30_000);
    expect(ownerRead.structuredContent).not.toHaveProperty("truncation");
    expect(ownerRead.structuredContent.nudge).toMatch(/script/);

    const intruderRead = (await tools.get.handler(
      { key, namespace },
      meta(agentB),
    )) as StructuredResult<{ success: boolean; message: string; entry?: unknown }>;
    expect(intruderRead.structuredContent.success).toBe(false);
    expect(intruderRead.structuredContent.message).toMatch(/another agent/);
    expect(intruderRead.structuredContent.entry).toBeUndefined();

    const intruderList = (await tools.list.handler(
      { namespace },
      meta(agentB),
    )) as StructuredResult<{ success: boolean; message: string; entries?: unknown[] }>;
    expect(intruderList.structuredContent.success).toBe(false);
    expect(intruderList.structuredContent.message).toMatch(/another agent/);
    expect(intruderList.structuredContent.entries).toBeUndefined();
  });

  type ViewResult = {
    content: Array<{ type: string; text: string }>;
    structuredContent: {
      success: boolean;
      message: string;
      details?: string;
      entry?: { value?: unknown; key?: string };
      view?: {
        path: string;
        type: string;
        total?: number;
        offset?: number;
        returned?: number;
        nextOffset?: number | null;
        oversized?: {
          offset: number;
          narrowPath: string | null;
          type: string;
          bytes: number;
          resumeOffset: number | null;
        };
      };
    };
  };

  test("kv-get path/offset/limit follows the spill hint to a bounded, pageable slice", async () => {
    const tools = buildServer();
    const rows = Array.from({ length: 400 }, (_, id) => ({ id, note: "r".repeat(100) }));
    const spill = await finalizeSwarmToolResult(
      "script-run",
      {
        ok: true,
        message: "Script run completed.",
        details: `result:\n${JSON.stringify({ rows }, null, 2)}`,
        data: { status: 200, data: { result: { rows } } },
      },
      { agentId: agentA },
    );
    const truncation = (
      spill.structuredContent as {
        truncation: { retrieval: string; shape: Array<{ path: string; items?: number }> };
      }
    ).truncation;
    expect(truncation.shape).toContainEqual(
      expect.objectContaining({ path: "outcome.data.data.result.rows", type: "array", items: 400 }),
    );
    // The hint is a literal, copy-pasteable call.
    const hinted = JSON.parse(
      truncation.retrieval.slice("kv-get(".length, truncation.retrieval.indexOf(") returns")),
    ) as { namespace: string; key: string; path: string; offset: number };
    expect(hinted.path).toBe("outcome.data.data.result.rows");

    const first = (await tools.get.handler(hinted, meta(agentA))) as ViewResult;
    const view = first.structuredContent.view!;
    expect(first.structuredContent.success).toBe(true);
    expect(view).toMatchObject({
      path: "outcome.data.data.result.rows",
      type: "array",
      total: 400,
    });
    expect(view.returned).toBeGreaterThan(0);
    expect(view.returned).toBeLessThan(400);
    expect(view.nextOffset).toBe(view.returned);
    expect(JSON.parse(first.structuredContent.details!)).toEqual(rows.slice(0, view.returned));
    expect(first.structuredContent.entry).not.toHaveProperty("value");
    expect(first.structuredContent.message).toContain("continue at view.nextOffset");
    expect(wireChannelBytes(first)).toBeLessThanOrEqual(MCP_RESULT_WIRE_LIMIT_BYTES);

    const next = (await tools.get.handler(
      { ...hinted, offset: view.nextOffset!, limit: 5 },
      meta(agentA),
    )) as ViewResult;
    expect(next.structuredContent.view).toMatchObject({ offset: view.nextOffset, returned: 5 });
    expect(JSON.parse(next.structuredContent.details!)).toEqual(
      rows.slice(view.nextOffset!, view.nextOffset! + 5),
    );

    const pastEnd = (await tools.get.handler(
      { ...hinted, offset: 10_000 },
      meta(agentA),
    )) as ViewResult;
    expect(pastEnd.structuredContent.success).toBe(true);
    expect(pastEnd.structuredContent.view).toMatchObject({
      total: 400,
      returned: 0,
      nextOffset: null,
    });
    expect(pastEnd.structuredContent.details).toBe("[]");

    const missing = (await tools.get.handler(
      { ...hinted, path: "outcome.data.nope" },
      meta(agentA),
    )) as ViewResult;
    expect(missing.structuredContent.success).toBe(false);
    expect(missing.structuredContent.message).toContain('no key "nope" under "outcome.data"');

    const badIndex = (await tools.get.handler(
      { ...hinted, path: "outcome.data.data.result.rows.400" },
      meta(agentA),
    )) as ViewResult;
    expect(badIndex.structuredContent.success).toBe(false);
    expect(badIndex.structuredContent.message).toContain("array of 400");

    const oneRow = (await tools.get.handler(
      { ...hinted, path: "outcome.data.data.result.rows.7" },
      meta(agentA),
    )) as ViewResult;
    expect(JSON.parse(oneRow.structuredContent.details!)).toEqual(rows[7]);
  });

  test("a shrunk kv-get page counts its note, so both channels stay within the cap", async () => {
    const tools = buildServer();
    const channelBytes = (res: ViewResult) => ({
      text: Buffer.byteLength(res.content.map((part) => part.text).join(""), "utf8"),
      structured: Buffer.byteLength(JSON.stringify(res.structuredContent), "utf8"),
    });
    const longKey = "k".repeat(900);
    await tools.set.handler(
      {
        key: "near-cap",
        value: {
          text: "a".repeat(20_000),
          rows: Array.from({ length: 400 }, (_, id) => ({ id, note: "r".repeat(100) })),
          [longKey]: [{ blob: "f".repeat(20_000) }],
        },
      },
      meta(agentA),
    );
    await tools.set.handler(
      { key: "dense", value: "x".repeat(20_000), valueType: "string" },
      meta(agentA),
    );
    const cases = [
      { key: "dense", args: { offset: 0 }, note: "Page shrunk", oversized: false },
      { args: { path: "text" }, note: "Page shrunk", oversized: false },
      { args: { path: "text", offset: 3 }, note: "Page shrunk", oversized: false },
      { args: { path: "rows" }, note: "Page shrunk", oversized: false },
      { args: { path: longKey }, note: `narrow the path to "${longKey}.0"`, oversized: true },
    ];
    for (const { key = "near-cap", args, note, oversized } of cases) {
      const res = (await tools.get.handler({ key, ...args }, meta(agentA))) as ViewResult;
      expect(res.structuredContent.success).toBe(true);
      expect(res.structuredContent.message).toContain(note);
      if (oversized) {
        expect(res.structuredContent.view?.nextOffset).toBeNull();
        expect(res.structuredContent.view?.oversized).toMatchObject({
          offset: 0,
          narrowPath: `${longKey}.0`,
          type: "object",
          resumeOffset: null,
        });
        expect(res.structuredContent.message).not.toContain("resume");
      } else {
        expect(res.structuredContent.view?.nextOffset).toBeGreaterThan(args.offset ?? 0);
        expect(res.structuredContent.view?.oversized).toBeUndefined();
      }
      const bytes = channelBytes(res);
      expect(bytes.text).toBeLessThanOrEqual(MCP_RESULT_WIRE_LIMIT_BYTES);
      expect(bytes.structured).toBeLessThanOrEqual(MCP_RESULT_WIRE_LIMIT_BYTES);
    }
  });

  test("oversized kv-get multibyte paths stay within the cap and keep recovery in both channels", async () => {
    const tools = buildServer();
    const textOf = (res: ViewResult) => res.content.map((part) => part.text).join("");
    const assertWithinCap = (res: ViewResult) => {
      const textBytes = Buffer.byteLength(textOf(res), "utf8");
      const structuredBytes = Buffer.byteLength(JSON.stringify(res.structuredContent), "utf8");
      expect(textBytes).toBeLessThanOrEqual(MCP_RESULT_WIRE_LIMIT_BYTES);
      expect(structuredBytes).toBeLessThanOrEqual(MCP_RESULT_WIRE_LIMIT_BYTES);
    };

    const longKey = "k".repeat(512);
    const longNamespace = "n".repeat(512);
    const bigBlob = "s".repeat(12_500);

    // Multibyte UTF-8 repro (repeat 900 and 920): full narrowPath fits once the
    // redundant header is compacted, and both channels expose "special" + resume.
    for (const repeatCount of [900, 920]) {
      const path = "界".repeat(repeatCount);
      await tools.set.handler(
        { key: longKey, value: { [path]: { special: bigBlob, tail: "ok" } } },
        meta(agentA),
      );
      const blocked = (await tools.get.handler(
        { key: longKey, path, offset: 0 },
        meta(agentA),
      )) as ViewResult;
      expect(blocked.structuredContent.success).toBe(true);
      assertWithinCap(blocked);
      expect(blocked.structuredContent.view).toMatchObject({
        path,
        type: "object",
        total: 2,
        offset: 0,
        returned: 0,
        nextOffset: null,
        oversized: {
          offset: 0,
          narrowPath: `${path}.special`,
          type: "string",
          resumeOffset: 1,
        },
      });
      const text = textOf(blocked);
      expect(text).toContain(`${path}.special`);
      expect(text).toContain("offset 1");
      expect(text).not.toContain("view.oversized.narrowPath");

      const recovered = (await tools.get.handler(
        { key: longKey, path: `${path}.special`, offset: 0 },
        meta(agentA),
      )) as ViewResult;
      expect(recovered.structuredContent.success).toBe(true);
      assertWithinCap(recovered);
      expect(recovered.structuredContent.view).toMatchObject({
        type: "string",
        total: bigBlob.length,
        offset: 0,
      });
      expect(recovered.structuredContent.view?.returned).toBeGreaterThan(0);
      expect(recovered.structuredContent.view?.nextOffset).toBeGreaterThan(0);
      expect(JSON.parse(recovered.structuredContent.details!)).toMatch(/^s+$/);

      const resumed = (await tools.get.handler(
        { key: longKey, path, offset: 1 },
        meta(agentA),
      )) as ViewResult;
      expect(resumed.structuredContent.success).toBe(true);
      assertWithinCap(resumed);
      expect(resumed.structuredContent.view?.nextOffset).toBeNull();
      expect(JSON.parse(resumed.structuredContent.details!)).toEqual({ tail: "ok" });
    }

    // Max-overhead multibyte path (512-byte namespace + 512-byte key + 3,045-byte path):
    // structured keeps full narrowPath while text falls back to appending the escaped child segment.
    const maxMultiPath = "界".repeat(1_015);
    await tools.set.handler(
      {
        namespace: longNamespace,
        key: longKey,
        value: { [maxMultiPath]: { "a.b": bigBlob, tail: "ok" } },
      },
      meta(agentA),
    );
    const maxMultiBlocked = (await tools.get.handler(
      { namespace: longNamespace, key: longKey, path: maxMultiPath, offset: 0 },
      meta(agentA),
    )) as ViewResult;
    expect(maxMultiBlocked.structuredContent.success).toBe(true);
    assertWithinCap(maxMultiBlocked);
    expect(maxMultiBlocked.structuredContent.view?.nextOffset).toBeNull();
    expect(maxMultiBlocked.structuredContent.view?.oversized).toMatchObject({
      offset: 0,
      narrowPath: `${maxMultiPath}.a\\.b`,
      type: "string",
      resumeOffset: 1,
    });
    expect(textOf(maxMultiBlocked)).toContain('".a\\.b"');
    expect(textOf(maxMultiBlocked)).toContain("offset 1");
    expect(textOf(maxMultiBlocked)).not.toContain("view.oversized.narrowPath");

    const maxMultiRecovered = (await tools.get.handler(
      { namespace: longNamespace, key: longKey, path: `${maxMultiPath}.a\\.b`, offset: 0 },
      meta(agentA),
    )) as ViewResult;
    expect(maxMultiRecovered.structuredContent.success).toBe(true);
    assertWithinCap(maxMultiRecovered);
    expect(maxMultiRecovered.structuredContent.view?.returned).toBeGreaterThan(0);

    const maxMultiResumed = (await tools.get.handler(
      { namespace: longNamespace, key: longKey, path: maxMultiPath, offset: 1 },
      meta(agentA),
    )) as ViewResult;
    expect(maxMultiResumed.structuredContent.success).toBe(true);
    assertWithinCap(maxMultiResumed);
    expect(JSON.parse(maxMultiResumed.structuredContent.details!)).toEqual({ tail: "ok" });
  });

  test("oversized kv-get JSON-escaped paths budget every fallback and support recovery and resume", async () => {
    const tools = buildServer();
    const textOf = (res: ViewResult) => res.content.map((part) => part.text).join("");
    const assertWithinCap = (res: ViewResult) => {
      const textBytes = Buffer.byteLength(textOf(res), "utf8");
      const structuredBytes = Buffer.byteLength(JSON.stringify(res.structuredContent), "utf8");
      expect(textBytes).toBeLessThanOrEqual(MCP_RESULT_WIRE_LIMIT_BYTES);
      expect(structuredBytes).toBeLessThanOrEqual(MCP_RESULT_WIRE_LIMIT_BYTES);
    };

    const longKey = "k".repeat(512);
    const longNamespace = "n".repeat(512);
    const bigBlob = "s".repeat(12_500);

    // JSON-escaped double-quote path with max key + namespace stays bounded with full recovery.
    const quotedPath = '"'.repeat(920);
    await tools.set.handler(
      {
        namespace: longNamespace,
        key: longKey,
        value: { [quotedPath]: { special: bigBlob, tail: "ok" } },
      },
      meta(agentA),
    );
    const quotedBlocked = (await tools.get.handler(
      { namespace: longNamespace, key: longKey, path: quotedPath, offset: 0 },
      meta(agentA),
    )) as ViewResult;
    expect(quotedBlocked.structuredContent.success).toBe(true);
    assertWithinCap(quotedBlocked);
    expect(quotedBlocked.structuredContent.view?.oversized).toMatchObject({
      narrowPath: `${quotedPath}.special`,
      resumeOffset: 1,
    });
    expect(textOf(quotedBlocked)).toContain("special");
    expect(textOf(quotedBlocked)).toContain("offset 1");
    expect(textOf(quotedBlocked)).not.toContain("view.oversized.narrowPath");

    // 6-byte JSON-escaped control-char path (\u0001 x 900 = 5,400 JSON bytes):
    // view.path + view.oversized.narrowPath alone would exceed 10KB, so structured drops
    // narrowPath while both channels still surface the child segment, unbounded hint, and resume;
    // both narrowed recovery and offset resume succeed within the cap via compact headers.
    const ctrlPath = "\u0001".repeat(900);
    await tools.set.handler(
      { key: longKey, value: { [ctrlPath]: { special: bigBlob, tail: "ok" } } },
      meta(agentA),
    );
    const ctrlBlocked = (await tools.get.handler(
      { key: longKey, path: ctrlPath, offset: 0 },
      meta(agentA),
    )) as ViewResult;
    expect(ctrlBlocked.structuredContent.success).toBe(true);
    assertWithinCap(ctrlBlocked);
    expect(ctrlBlocked.structuredContent.view?.nextOffset).toBeNull();
    expect(ctrlBlocked.structuredContent.view?.oversized).toMatchObject({
      offset: 0,
      narrowPath: null,
      type: "string",
      resumeOffset: 1,
    });
    expect(textOf(ctrlBlocked)).toContain('".special"');
    expect(textOf(ctrlBlocked)).toContain("ctx.swarm.kv_get");
    expect(textOf(ctrlBlocked)).toContain("offset 1");
    expect(textOf(ctrlBlocked)).not.toContain("view.oversized.narrowPath");

    const ctrlRecovered = (await tools.get.handler(
      { key: longKey, path: `${ctrlPath}.special`, offset: 0 },
      meta(agentA),
    )) as ViewResult;
    expect(ctrlRecovered.structuredContent.success).toBe(true);
    assertWithinCap(ctrlRecovered);
    expect(ctrlRecovered.structuredContent.view?.type).toBe("string");
    expect(ctrlRecovered.structuredContent.view?.returned).toBeGreaterThan(0);
    expect(ctrlRecovered.structuredContent.view?.nextOffset).toBeGreaterThan(0);

    const ctrlResumed = (await tools.get.handler(
      { key: longKey, path: ctrlPath, offset: 1 },
      meta(agentA),
    )) as ViewResult;
    expect(ctrlResumed.structuredContent.success).toBe(true);
    assertWithinCap(ctrlResumed);
    expect(ctrlResumed.structuredContent.view?.nextOffset).toBeNull();
    expect(JSON.parse(ctrlResumed.structuredContent.details!)).toEqual({ tail: "ok" });
  });

  test("oversized kv-get root and unaddressable JSON-escaped fallbacks stay within the cap", async () => {
    const tools = buildServer();
    const textOf = (res: ViewResult) => res.content.map((part) => part.text).join("");
    const assertWithinCap = (res: ViewResult) => {
      const textBytes = Buffer.byteLength(textOf(res), "utf8");
      const structuredBytes = Buffer.byteLength(JSON.stringify(res.structuredContent), "utf8");
      expect(textBytes).toBeLessThanOrEqual(MCP_RESULT_WIRE_LIMIT_BYTES);
      expect(structuredBytes).toBeLessThanOrEqual(MCP_RESULT_WIRE_LIMIT_BYTES);
    };

    const longKey = "k".repeat(512);
    const bigBlob = "s".repeat(12_500);
    const ctrlPath = "\u0001".repeat(900);

    // Root oversized entry whose child key alone is 5,400 JSON bytes: structured keeps
    // narrowPath while text falls back to unbounded/script recovery instead of an invisible field.
    await tools.set.handler(
      { key: longKey, value: { [ctrlPath]: bigBlob, tail: "ok" } },
      meta(agentA),
    );
    const ctrlRootBlocked = (await tools.get.handler(
      { key: longKey, offset: 0 },
      meta(agentA),
    )) as ViewResult;
    expect(ctrlRootBlocked.structuredContent.success).toBe(true);
    assertWithinCap(ctrlRootBlocked);
    expect(ctrlRootBlocked.structuredContent.view?.nextOffset).toBeNull();
    expect(ctrlRootBlocked.structuredContent.view?.oversized).toMatchObject({
      offset: 0,
      narrowPath: ctrlPath,
      type: "string",
      resumeOffset: 1,
    });
    expect(textOf(ctrlRootBlocked)).toContain("ctx.swarm.kv_get");
    expect(textOf(ctrlRootBlocked)).toContain("offset 1");
    expect(textOf(ctrlRootBlocked)).not.toContain("view.oversized.narrowPath");

    const ctrlRootRecovered = (await tools.get.handler(
      { key: longKey, path: ctrlPath, offset: 0 },
      meta(agentA),
    )) as ViewResult;
    expect(ctrlRootRecovered.structuredContent.success).toBe(true);
    assertWithinCap(ctrlRootRecovered);
    expect(ctrlRootRecovered.structuredContent.view?.returned).toBeGreaterThan(0);

    const ctrlRootResumed = (await tools.get.handler(
      { key: longKey, offset: 1 },
      meta(agentA),
    )) as ViewResult;
    expect(ctrlRootResumed.structuredContent.success).toBe(true);
    assertWithinCap(ctrlRootResumed);
    expect(JSON.parse(ctrlRootResumed.structuredContent.details!)).toEqual({ tail: "ok" });

    // Unaddressable (empty key) under a 5,400-byte JSON-escaped path still stays within the cap.
    await tools.set.handler(
      { key: longKey, value: { [ctrlPath]: { "": bigBlob, tail: "ok" } } },
      meta(agentA),
    );
    const ctrlUnaddressable = (await tools.get.handler(
      { key: longKey, path: ctrlPath, offset: 0 },
      meta(agentA),
    )) as ViewResult;
    expect(ctrlUnaddressable.structuredContent.success).toBe(true);
    assertWithinCap(ctrlUnaddressable);
    expect(ctrlUnaddressable.structuredContent.view?.oversized).toMatchObject({
      offset: 0,
      narrowPath: null,
      resumeOffset: 1,
    });
    expect(textOf(ctrlUnaddressable)).toContain("ctx.swarm.kv_get");
    expect(textOf(ctrlUnaddressable)).toContain("offset 1");

    const ctrlUnaddressableResumed = (await tools.get.handler(
      { key: longKey, path: ctrlPath, offset: 1 },
      meta(agentA),
    )) as ViewResult;
    expect(ctrlUnaddressableResumed.structuredContent.success).toBe(true);
    assertWithinCap(ctrlUnaddressableResumed);
    expect(JSON.parse(ctrlUnaddressableResumed.structuredContent.details!)).toEqual({ tail: "ok" });
  });

  test("every spill shape path, long or empty-keyed, works as a kv-get path", async () => {
    const tools = buildServer();
    const rows = (n: number) =>
      Array.from({ length: n }, (_, id) => ({ id, note: "r".repeat(60) }));
    const longKey = "L".repeat(200);
    const values = {
      long: { [longKey]: rows(80), small: 1 },
      emptyRoot: { "": rows(80), small: 1 },
      emptyNested: { outer: { "": rows(80), side: rows(40) }, small: 1 },
      overMax: { ["X".repeat(1_100)]: rows(80), small: 1 },
    };
    for (const [key, value] of Object.entries(values)) {
      await tools.set.handler({ key, value: JSON.stringify(value) }, meta(agentA));
      const shape = summarizeKvShape(value);
      expect(shape.length).toBeGreaterThan(0);
      for (const entry of shape) {
        const res = (await tools.get.handler(
          { key, path: entry.path, ...(entry.items === undefined ? {} : { offset: 0 }) },
          meta(agentA),
        )) as ViewResult;
        expect(res.structuredContent.success).toBe(true);
        expect(res.structuredContent.view).toMatchObject({ path: entry.path, type: entry.type });
        if (entry.items !== undefined) {
          expect(res.structuredContent.view!.total).toBe(entry.items);
        }
      }
      if (key === "long") expect(shape[0]!.path).toBe(longKey);
    }
  });

  test("kv-incr creates + increments + reports value", async () => {
    const tools = buildServer();
    const r1 = (await tools.incr.handler({ key: "ctr", by: 5 }, meta(agentA))) as StructuredResult<{
      entry: { value: number; valueType: string };
    }>;
    expect(r1.structuredContent.entry.value).toBe(5);
    expect(r1.structuredContent.entry.valueType).toBe("integer");
    const r2 = (await tools.incr.handler({ key: "ctr" }, meta(agentA))) as StructuredResult<{
      entry: { value: number };
    }>;
    expect(r2.structuredContent.entry.value).toBe(6);
  });

  test("kv-incr returns structured error on valueType collision", async () => {
    const tools = buildServer();
    await tools.set.handler({ key: "obj", value: { n: 1 } }, meta(agentA));
    const r = (await tools.incr.handler({ key: "obj" }, meta(agentA))) as StructuredResult<{
      success: boolean;
      message: string;
    }>;
    expect(r.structuredContent.success).toBe(false);
    expect(r.structuredContent.message).toMatch(/Cannot INCR/);
  });

  test("cross-agent write is rejected for non-lead callers", async () => {
    const tools = buildServer();
    const r = (await tools.set.handler(
      { key: "k", value: 1, namespace: `task:agent:${agentB}` },
      meta(agentA),
    )) as StructuredResult<{ success: boolean; message: string }>;
    expect(r.structuredContent.success).toBe(false);
    expect(r.structuredContent.message).toMatch(/lead/);
  });

  test("lead can write to another agent's namespace", async () => {
    const tools = buildServer();
    const r = (await tools.set.handler(
      { key: "k", value: 1, namespace: `task:agent:${agentB}`, valueType: "integer" },
      meta(lead),
    )) as StructuredResult<{ success: boolean; namespace: string }>;
    expect(r.structuredContent.success).toBe(true);
    expect(r.structuredContent.namespace).toBe(`task:agent:${agentB}`);
  });

  test("missing agent header → namespace cannot be resolved", async () => {
    const tools = buildServer();
    const r = (await tools.get.handler({ key: "k" }, meta(undefined))) as StructuredResult<{
      success: boolean;
      message: string;
    }>;
    expect(r.structuredContent.success).toBe(false);
    expect(r.structuredContent.message).toMatch(/namespace/);
  });

  test("page namespace writes are rejected (MCP can't be a page)", async () => {
    const tools = buildServer();
    const r = (await tools.set.handler(
      { key: "k", value: 1, namespace: "task:page:doesntmatter" },
      meta(agentA),
    )) as StructuredResult<{ success: boolean; message: string }>;
    expect(r.structuredContent.success).toBe(false);
    expect(r.structuredContent.message).toMatch(/page-proxy/);
  });
});
