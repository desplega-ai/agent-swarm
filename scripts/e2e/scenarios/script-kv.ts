import { sql } from "../db";
import { asRecord, asRecords, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario } from "../run";
import {
  callToolErr,
  callToolOk,
  getLead,
  registerAgent,
  structured,
  toolText,
  withMcp,
} from "./script-helpers";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Flow `kv`: the whole KV surface. Header-resolved and explicit-namespace routes (get, put,
 * delete, list, incr), value types, TTL and expiry, targeted views, namespace authorization
 * (other agents, reserved families, pages, the private MCP overflow namespace), size limits,
 * the kv-set / kv-get / kv-incr / kv-list / kv-delete tools, and the 24-hour
 * `mcp:overflow:<agentId>` spill an oversized tool result leaves behind.
 */
export const scriptKv: Scenario = {
  name: "script-kv",
  order: 460,
  async run(ctx) {
    const agentId = await registerAgent(ctx, "kv");
    const otherId = await registerAgent(ctx, "kv-other");
    const leadId = await getLead(ctx);
    const own = `task:agent:${agentId}`;
    const nsName = `e2e-kv-${ctx.nonce}`;

    // ── header-resolved routes: the namespace is the calling agent's ──
    const put = await ctx.api("PUT", "/api/kv/greeting", {
      agentId,
      body: { value: { hello: ctx.nonce } },
    });
    expectStatus(put, [200], "put json");
    const entry = asRecord(put.json);
    expect(
      entry.namespace === own &&
        entry.key === "greeting" &&
        entry.valueType === "json" &&
        entry.expiresAt === null &&
        asRecord(entry.value).hello === ctx.nonce &&
        typeof entry.createdAt === "number" &&
        typeof entry.updatedAt === "number",
      `kv put response is wrong: ${put.text}`,
    );
    const row = ctx.db.get<{ value: string; value_type: string }>(
      sql`SELECT value, value_type FROM kv_entries WHERE namespace = ${own} AND key = ${"greeting"}`,
    );
    expect(row?.value_type === "json" && row.value.includes(ctx.nonce), "kv row not persisted");
    const got = await ctx.api("GET", "/api/kv/greeting", { agentId });
    expectStatus(got, [200], "get");
    expect(
      JSON.stringify(got.json) === JSON.stringify(put.json),
      "get must return what put stored",
    );
    expectStatus(
      await ctx.api("GET", "/api/kv/greeting", { agentId: otherId }),
      [404],
      "another agent's namespace does not hold the key",
    );
    expectStatus(await ctx.api("GET", "/api/kv/greeting"), [400], "get without a namespace");
    expectStatus(
      await ctx.api("GET", "/api/kv/greeting", { apiKey: null, agentId }),
      [401],
      "no key",
    );

    const text = await ctx.api("PUT", "/api/kv/label", {
      agentId,
      body: { value: "plain text", valueType: "string", expiresInSec: 60 },
    });
    expectStatus(text, [200], "put string with ttl");
    const textEntry = asRecord(text.json);
    expect(
      textEntry.valueType === "string" &&
        textEntry.value === "plain text" &&
        Number(textEntry.expiresAt) - Number(textEntry.createdAt) >= 59_000 &&
        Number(textEntry.expiresAt) - Number(textEntry.createdAt) <= 61_000,
      `string put with a 60s ttl is wrong: ${text.text}`,
    );
    expectStatus(
      await ctx.api("PUT", "/api/kv/bad-int", {
        agentId,
        body: { value: 1.5, valueType: "integer" },
      }),
      [400],
      "non-integer value for an integer key",
    );
    expectStatus(
      await ctx.api("PUT", "/api/kv/bad-str", { agentId, body: { value: 5, valueType: "string" } }),
      [400],
      "number for a string key",
    );
    expectStatus(
      await ctx.api("PUT", "/api/kv/bad-ttl", { agentId, body: { value: 1, expiresInSec: -1 } }),
      [400],
      "negative ttl",
    );

    // expiry: an entry past its ttl is gone for get and list
    expectStatus(
      await ctx.api("PUT", "/api/kv/short-lived", {
        agentId,
        body: { value: 1, expiresInSec: 1 },
      }),
      [200],
      "put with a one second ttl",
    );
    const expired = await pollUntil(async () => {
      const response = await ctx.api("GET", "/api/kv/short-lived", { agentId });
      return response.status === 404;
    }, 8_000);
    expect(expired, "an entry never expired after its ttl");
    const afterExpiry = await ctx.api("GET", "/api/kv?prefix=short-lived", { agentId });
    expect(asRecord(afterExpiry.json).total === 0, "expired entries must leave the list");

    // incr: creates, increments, decrements, refuses other value types
    const incr = await ctx.api("POST", "/api/kv/counter/incr", { agentId, body: { by: 5 } });
    expectStatus(incr, [200], "incr");
    expect(
      asRecord(incr.json).value === 5 && asRecord(incr.json).valueType === "integer",
      "incr must create an integer entry",
    );
    const incrDefault = await ctx.api("POST", "/api/kv/counter/incr", { agentId });
    expect(asRecord(incrDefault.json).value === 6, "incr without a body adds one");
    const decr = await ctx.api("POST", "/api/kv/counter/incr", { agentId, body: { by: -10 } });
    expect(asRecord(decr.json).value === -4, "incr with a negative step decrements");
    expectStatus(
      await ctx.api("POST", "/api/kv/greeting/incr", { agentId, body: {} }),
      [409],
      "incr on a json entry",
    );
    expectStatus(
      await ctx.api("POST", "/api/kv/counter/incr", { agentId, body: { by: 1.5 } }),
      [400],
      "incr with a fractional step",
    );

    // targeted view: dot path + offset/limit page
    await ctx.api("PUT", "/api/kv/doc", {
      agentId,
      body: { value: { rows: [10, 20, 30, 40, 50], name: "doc" } },
    });
    const view = await ctx.api("GET", "/api/kv/doc?path=rows&offset=1&limit=2", { agentId });
    expectStatus(view, [200], "get a view");
    const viewBody = asRecord(view.json);
    expect(
      JSON.stringify(viewBody.value) === JSON.stringify([20, 30]) &&
        JSON.stringify(viewBody.view) ===
          JSON.stringify({
            path: "rows",
            type: "array",
            total: 5,
            offset: 1,
            returned: 2,
            nextOffset: 3,
          }),
      `view slice is wrong: ${view.text}`,
    );
    expectStatus(
      await ctx.api("GET", "/api/kv/doc?path=nope.deep", { agentId }),
      [400],
      "bad path",
    );

    // string paging: a lone high surrogate is a whole char, and the emoji after it stays whole
    await ctx.api("PUT", "/api/kv/surrogates", { agentId, body: { value: { s: "\ud83d😀" } } });
    const pages: unknown[] = [];
    for (let offset: unknown = 0; typeof offset === "number" && pages.length < 4; ) {
      const page = await ctx.api("GET", `/api/kv/surrogates?path=s&offset=${offset}&limit=1`, {
        agentId,
      });
      expectStatus(page, [200], "page a string");
      const body = asRecord(page.json);
      pages.push(body.value);
      offset = asRecord(body.view).nextOffset;
    }
    expect(
      JSON.stringify(pages) === JSON.stringify(["\ud83d", "😀"]),
      `string pages split a surrogate pair: ${JSON.stringify(pages)}`,
    );

    // list: prefix, pagination, total
    for (const suffix of ["a", "b", "c"]) {
      await ctx.api("PUT", `/api/kv/page-${suffix}`, { agentId, body: { value: suffix } });
    }
    const listed = await ctx.api("GET", "/api/kv?prefix=page-&limit=2&offset=1", { agentId });
    expectStatus(listed, [200], "list");
    const listedBody = asRecord(listed.json);
    expect(
      listedBody.namespace === own &&
        listedBody.total === 3 &&
        asRecords(listedBody, "entries")
          .map((item) => item.key)
          .join(",") === "page-b,page-c",
      `list pagination is wrong: ${listed.text.slice(0, 300)}`,
    );
    expectStatus(await ctx.api("GET", "/api/kv?limit=0", { agentId }), [400], "list limit 0");
    expectStatus(await ctx.api("GET", "/api/kv?limit=1001", { agentId }), [400], "list limit 1001");

    // delete
    expectStatus(await ctx.api("DELETE", "/api/kv/page-a", { agentId }), [204], "delete");
    expectStatus(await ctx.api("DELETE", "/api/kv/page-a", { agentId }), [404], "delete again");
    expectStatus(await ctx.api("GET", "/api/kv/page-a", { agentId }), [404], "get deleted");
    expectStatus(await ctx.api("DELETE", "/api/kv/page-b"), [400], "delete without a namespace");

    // ── header precedence: X-Page-Id wins, an unknown X-Source-Task-Id falls back to the agent ──
    const page = await ctx.api("PUT", "/api/kv/page-key", {
      agentId,
      headers: { "X-Page-Id": `pg-${ctx.nonce}` },
      body: { value: 1 },
    });
    expectStatus(page, [200], "put through a page header");
    expect(asRecord(page.json).namespace === `task:page:pg-${ctx.nonce}`, "page namespace");
    const pageExplicit = await ctx.api("PUT", `/api/kv/_/${nsName}/elsewhere`, {
      agentId,
      headers: { "X-Page-Id": `pg-${ctx.nonce}` },
      body: { value: 2 },
    });
    expect(
      asRecord(pageExplicit.json).namespace === `task:page:pg-${ctx.nonce}`,
      "a page header must pin the namespace even on the explicit route",
    );
    const fallback = await ctx.api("GET", "/api/kv?prefix=greeting", {
      agentId,
      headers: { "X-Source-Task-Id": "00000000-0000-4000-8000-000000000000" },
    });
    expect(asRecord(fallback.json).namespace === own, "unknown task id falls back to the agent");
    await ctx.api("DELETE", "/api/kv/page-key", {
      agentId,
      headers: { "X-Page-Id": `pg-${ctx.nonce}` },
    });

    // ── explicit-namespace routes ──
    const explicitPut = await ctx.api("PUT", `/api/kv/_/${nsName}/doc`, {
      body: { value: { rows: [1, 2, 3] } },
    });
    expectStatus(explicitPut, [200], "explicit put");
    expect(asRecord(explicitPut.json).namespace === nsName, "explicit namespace");
    const explicitGet = await ctx.api("GET", `/api/kv/_/${nsName}/doc?path=rows&limit=2`);
    expect(
      JSON.stringify(asRecord(explicitGet.json).value) === JSON.stringify([1, 2]),
      "explicit get must support views",
    );
    const explicitIncr = await ctx.api("POST", `/api/kv/_/${nsName}/hits/incr`, {
      body: { by: 2 },
    });
    expect(asRecord(explicitIncr.json).value === 2, "explicit incr");
    const explicitList = await ctx.api("GET", `/api/kv/_/${nsName}`);
    expect(
      asRecord(explicitList.json).total === 2 && asRecord(explicitList.json).namespace === nsName,
      "explicit list",
    );
    const slashKey = encodeURIComponent("folder/item");
    expectStatus(
      await ctx.api("PUT", `/api/kv/_/${nsName}/${slashKey}`, { body: { value: "slash" } }),
      [200],
      "put a key with a slash",
    );
    const slashGet = await ctx.api("GET", `/api/kv/_/${nsName}/${slashKey}`);
    expect(asRecord(slashGet.json).key === "folder/item", "percent-encoded keys decode");
    expectStatus(
      await ctx.api("GET", `/api/kv/_/${nsName}/missing`),
      [404],
      "explicit get missing",
    );
    expectStatus(await ctx.api("DELETE", `/api/kv/_/${nsName}/doc`), [204], "explicit delete");
    expectStatus(
      await ctx.api("DELETE", `/api/kv/_/${nsName}/doc`),
      [404],
      "explicit delete again",
    );
    expectStatus(await ctx.api("GET", "/api/kv/_/bad%20ns/key"), [400], "invalid namespace");

    // ── authorization ──
    expectStatus(
      await ctx.api("PUT", `/api/kv/_/task:agent:${otherId}/x`, { agentId, body: { value: 1 } }),
      [403],
      "a worker may not write another agent's namespace",
    );
    expectStatus(
      await ctx.api("PUT", `/api/kv/_/task:agent:${otherId}/x`, {
        agentId: leadId,
        body: { value: 1 },
      }),
      [200],
      "a lead may write another agent's namespace",
    );
    expectStatus(
      await ctx.api("DELETE", `/api/kv/_/task:agent:${otherId}/x`, { agentId }),
      [403],
      "delete in another agent's namespace",
    );
    expectStatus(
      await ctx.api("POST", `/api/kv/_/task:agent:${otherId}/x/incr`, { agentId }),
      [403],
      "incr in another agent's namespace",
    );
    expectStatus(
      await ctx.api("DELETE", `/api/kv/_/task:agent:${otherId}/x`, { agentId: leadId }),
      [204],
      "lead delete",
    );
    expectStatus(
      await ctx.api("PUT", "/api/kv/_/apps/x", { agentId, body: { value: 1 } }),
      [403],
      "reserved namespace",
    );
    // The Lead's workflow-suggestion ledger: a worker write could fake a person's decline.
    const ledgerKey = encodeURIComponent(`u/e2e-${ctx.nonce}/p/task-1`);
    expectStatus(
      await ctx.api("PUT", `/api/kv/_/workflow-suggest/${ledgerKey}`, {
        agentId,
        body: { value: { state: "declined" }, valueType: "json" },
      }),
      [403],
      "a worker may not write the workflow-suggest ledger",
    );
    expectStatus(
      await ctx.api("PUT", `/api/kv/_/workflow-suggest/${ledgerKey}`, {
        agentId: leadId,
        body: { value: { state: "declined" }, valueType: "json" },
      }),
      [200],
      "the lead writes the workflow-suggest ledger",
    );
    expectStatus(
      await ctx.api("DELETE", `/api/kv/_/workflow-suggest/${ledgerKey}`, { agentId: leadId }),
      [204],
      "the lead deletes its ledger record",
    );
    // Slack profile emails decide the email-domain allowlist and the user auto-link:
    // only the API's users.info writer stores them, not an agent and not the lead.
    const enrichNs = "integration:user-enrichment:slack";
    const enrichKey = `U${ctx.nonce}`;
    const forgedProfile = { email: "e2e@example.com", name: "e2e", fetchedAt: "2026-01-01" };
    for (const [method, caller] of [
      ["PUT", agentId],
      ["PUT", leadId],
      ["DELETE", agentId],
    ] as const) {
      const res = await ctx.api(method, `/api/kv/_/${enrichNs}/${enrichKey}`, {
        agentId: caller,
        body: method === "PUT" ? { value: forgedProfile } : undefined,
      });
      expectStatus(res, [403], `${method} on the Slack enrichment cache`);
      expect(res.text.includes("profile enrichment"), `wrong refusal: ${res.text}`);
    }
    expect(
      ctx.db.get(
        sql`SELECT key FROM kv_entries WHERE namespace = ${enrichNs} AND key = ${enrichKey}`,
      ) == null,
      "a refused enrichment write left a row",
    );
    expectStatus(
      await ctx.api("GET", `/api/kv/_/${enrichNs}/${enrichKey}`, { agentId }),
      [404],
      "the Slack enrichment cache stays readable",
    );
    expectStatus(
      await ctx.api("PUT", "/api/kv/_/task:page:someone/x", { agentId, body: { value: 1 } }),
      [403],
      "page namespace without a page session",
    );
    expectStatus(
      await ctx.api("PUT", `/api/kv/_/${nsName}/${encodeURIComponent("_room/state")}`, {
        agentId,
        body: { value: 1 },
      }),
      [403],
      "reserved room snapshot key",
    );
    expectStatus(
      await ctx.api("GET", "/api/kv/_/session-labels/x", { agentId }),
      [403],
      "private reserved namespace read",
    );
    expectStatus(
      await ctx.api("PUT", `/api/kv/_/mcp:overflow:${otherId}/x`, { agentId, body: { value: 1 } }),
      [403],
      "write to another agent's overflow namespace",
    );
    expectStatus(
      await ctx.api("GET", `/api/kv/_/mcp:overflow:${otherId}/x`, { agentId: leadId }),
      [403],
      "even a lead may not read another agent's overflow namespace",
    );
    const big = await ctx.api("PUT", "/api/kv/too-big", {
      agentId,
      body: { value: "x".repeat(2 * 1024 * 1024 + 16) },
    });
    expectStatus(big, [413], "value above 2 MiB");

    // ── MCP tools ──
    await withMcp(ctx, agentId, async (mcp) => {
      const set = await callToolOk(mcp, "kv-set", { key: "tool-key", value: { n: 1 } });
      const setEntry = asRecord(structured(set).entry);
      expect(
        structured(set).namespace === own &&
          setEntry.key === "tool-key" &&
          setEntry.valueType === "json",
        "kv-set must write the caller's namespace",
      );
      const viaHttp = await ctx.api("GET", "/api/kv/tool-key", { agentId });
      expect(
        JSON.stringify(asRecord(viaHttp.json).value) === JSON.stringify({ n: 1 }),
        "the tool and the HTTP surface must share the same store",
      );
      const setString = await callToolOk(mcp, "kv-set", {
        key: "tool-str",
        value: "words",
        valueType: "string",
        expiresInSec: 120,
      });
      const setStringEntry = asRecord(structured(setString).entry);
      expect(
        setStringEntry.valueType === "string" && Number(setStringEntry.expiresAt) > Date.now(),
        "kv-set must honour valueType and expiresInSec",
      );
      await callToolOk(mcp, "kv-set", {
        key: "tool-explicit",
        value: 1,
        namespace: nsName,
      });
      const got = await callToolOk(mcp, "kv-get", { key: "tool-key" });
      expect(
        asRecord(asRecord(structured(got).entry).value).n === 1 && toolText(got).includes("Found"),
        "kv-get must return the entry",
      );
      const missing = await callToolOk(mcp, "kv-get", { key: "no-such-key" });
      expect(structured(missing).entry === null, "kv-get of a missing key returns entry:null");
      await callToolOk(mcp, "kv-set", { key: "tool-doc", value: { rows: [1, 2, 3, 4] } });
      const sliced = await callToolOk(mcp, "kv-get", {
        key: "tool-doc",
        path: "rows",
        offset: 1,
        limit: 2,
      });
      const slicedView = asRecord(structured(sliced).view);
      expect(
        slicedView.total === 4 && slicedView.returned === 2 && slicedView.nextOffset === 3,
        `kv-get view is wrong: ${JSON.stringify(slicedView)}`,
      );
      expect(toolText(sliced).includes("[2,3]"), "kv-get view must render the slice");
      const incr = await callToolOk(mcp, "kv-incr", { key: "tool-ctr", by: 4 });
      expect(asRecord(structured(incr).entry).value === 4, "kv-incr");
      expect(
        asRecord(structured(await callToolOk(mcp, "kv-incr", { key: "tool-ctr" })).entry).value ===
          5,
        "kv-incr default step",
      );
      const incrCollision = await callToolErr(mcp, "kv-incr", { key: "tool-key" });
      expect(toolText(incrCollision).includes("Cannot INCR"), "kv-incr on a json entry");
      const list = await callToolOk(mcp, "kv-list", { prefix: "tool-", limit: 10 });
      const listKeys = asRecords(structured(list), "entries").map((item) => item.key);
      expect(
        ["tool-ctr", "tool-doc", "tool-key", "tool-str"].every((key) => listKeys.includes(key)) &&
          Number(structured(list).total) >= 4,
        `kv-list is missing entries: ${listKeys.join(",")}`,
      );
      const explicitList = await callToolOk(mcp, "kv-list", { namespace: nsName });
      expect(
        asRecords(structured(explicitList), "entries").some((item) => item.key === "tool-explicit"),
        "kv-list with a namespace",
      );
      const deleted = await callToolOk(mcp, "kv-delete", { key: "tool-key" });
      expect(structured(deleted).deleted === true, "kv-delete");
      const deletedAgain = await callToolOk(mcp, "kv-delete", { key: "tool-key" });
      expect(structured(deletedAgain).deleted === false, "kv-delete of a missing key");
      expectStatus(
        await ctx.api("GET", "/api/kv/tool-key", { agentId }),
        [404],
        "tool-deleted key",
      );

      for (const [name, args] of [
        ["kv-set", { key: "x", value: 1, namespace: `task:agent:${otherId}` }],
        ["kv-set", { key: "x", value: 1, namespace: "apps" }],
        ["kv-set", { key: "x", value: 1, namespace: "task:page:abc" }],
        ["kv-set", { key: "_room/x", value: 1, namespace: nsName }],
        ["kv-set", { key: "x", value: 1.5, valueType: "integer" }],
        ["kv-set", { key: "x", value: 1, namespace: `mcp:overflow:${otherId}` }],
        ["kv-delete", { key: "x", namespace: `task:agent:${otherId}` }],
        ["kv-set", { key: "x", value: 1, namespace: "integration:user-enrichment:slack" }],
        ["kv-delete", { key: "x", namespace: "integration:user-enrichment:slack" }],
        ["kv-incr", { key: "x", namespace: "apps" }],
        ["kv-get", { key: "x", namespace: `mcp:overflow:${otherId}` }],
        ["kv-get", { key: "x", namespace: "session-labels" }],
        ["kv-list", { namespace: `mcp:overflow:${otherId}` }],
      ] as const) {
        const refused = await callToolErr(mcp, name, { ...args });
        expect(String(structured(refused).message).length > 0, `${name} refusal has no message`);
      }
    });
    // a lead may write into another agent's namespace through the tool too
    await withMcp(ctx, leadId, async (mcp) => {
      await callToolOk(mcp, "kv-set", {
        key: "lead-wrote",
        value: 1,
        namespace: `task:agent:${otherId}`,
      });
    });
    expectStatus(
      await ctx.api("GET", `/api/kv/_/task:agent:${otherId}/lead-wrote`),
      [200],
      "lead tool write",
    );

    // ── the MCP overflow spill: a result above the 10 KB ceiling is kept for 24 hours ──
    await withMcp(ctx, agentId, async (mcp) => {
      const huge = await callToolOk(mcp, "script-run", {
        source: `export default async function () { return { blob: "z".repeat(40000), tag: "${ctx.nonce}" }; }`,
        intent: `e2e overflow ${ctx.nonce}`,
      });
      const truncation = asRecord(structured(huge).truncation);
      expect(truncation.truncated === true, "an oversized tool result must be truncated");
      expect(
        Number(truncation.originalBytes) > 40_000 && truncation.limitBytes === 10_000,
        `truncation sizes are wrong: ${JSON.stringify(truncation).slice(0, 300)}`,
      );
      const pointer = asString(truncation.fullValueAt, "fullValueAt");
      const prefix = `kv://mcp:overflow:${agentId}/`;
      expect(pointer.startsWith(prefix), `the pointer must name the agent's overflow: ${pointer}`);
      const spilledKey = pointer.slice(prefix.length);
      expect(spilledKey.startsWith("v1/script-run/"), `spill key is wrong: ${spilledKey}`);
      expect(toolText(huge).length < 12_000, "the wire result must stay under the ceiling");

      const overflowNs = `mcp:overflow:${agentId}`;
      const spilled = await ctx.api(
        "GET",
        `/api/kv/_/${overflowNs}/${encodeURIComponent(spilledKey)}`,
        { agentId },
      );
      expectStatus(spilled, [200], "the owner reads its spilled result");
      const spilledEntry = asRecord(spilled.json);
      expect(
        spilledEntry.valueType === "string" &&
          Math.abs(Number(spilledEntry.expiresAt) - Number(spilledEntry.createdAt) - DAY_MS) <
            60_000,
        "the spill must expire after 24 hours",
      );
      const payload = asRecord(JSON.parse(String(spilledEntry.value)));
      expect(
        payload.toolName === "script-run" &&
          String(JSON.stringify(payload.outcome)).includes(ctx.nonce) &&
          String(JSON.stringify(payload.outcome)).includes("zzzzzzzzzz"),
        "the spill must hold the complete tool result",
      );
      expectStatus(
        await ctx.api("GET", `/api/kv/_/${overflowNs}/${encodeURIComponent(spilledKey)}`, {
          agentId: otherId,
        }),
        [403],
        "another agent must not read the spill",
      );
      // kv-get is the retrieval path and is exempt from the spill itself
      const page = await callToolOk(mcp, "kv-get", {
        namespace: overflowNs,
        key: spilledKey,
        path: "outcome.data.data.result.tag",
      });
      expect(
        toolText(page).includes(ctx.nonce) && asRecord(structured(page).view).type === "string",
        "kv-get must page into a spilled result by path",
      );

      // ── bounded kv-get pagination: oversized entry recovery without same-offset loop ──
      const wireLimit = 10_000;
      const assertWireBounded = (res: Awaited<ReturnType<typeof callToolOk>>, label: string) => {
        const textBytes = Buffer.byteLength(toolText(res), "utf8");
        const structuredBytes = Buffer.byteLength(JSON.stringify(structured(res)), "utf8");
        expect(
          textBytes <= wireLimit && structuredBytes <= wireLimit,
          `${label} exceeded ${wireLimit}-byte cap (text=${textBytes}, structured=${structuredBytes})`,
        );
      };

      const bigScript = "s".repeat(12_500);
      const nodes = Array.from({ length: 46 }, (_, i) =>
        i === 3
          ? { id: "node-3", type: "script", config: { source: bigScript } }
          : { id: `node-${i}`, type: "agent", label: `step ${i}` },
      );
      await callToolOk(mcp, "kv-set", {
        key: "wf-nodes-oversized",
        value: { workflow: { definition: { nodes } } },
      });

      const nodesPath = "workflow.definition.nodes";
      const collectedIds: string[] = [];
      let cursor: number | null = 0;
      let blockedView: Record<string, unknown> | undefined;
      let blockedMsg = "";
      for (let step = 0; step < 10 && cursor !== null; step++) {
        const res = await callToolOk(mcp, "kv-get", {
          key: "wf-nodes-oversized",
          path: nodesPath,
          offset: cursor,
        });
        assertWireBounded(res, `nodes page offset=${cursor}`);
        const body = structured(res);
        const view = asRecord(body.view);
        const next = (view.nextOffset ?? null) as number | null;
        expect(
          next === null || next > cursor,
          `kv-get returned non-advancing nextOffset=${String(next)} at offset=${cursor}`,
        );
        const items = JSON.parse(asString(body.details, "details")) as Array<{ id: string }>;
        collectedIds.push(...items.map((item) => item.id));
        if (view.oversized !== undefined) {
          blockedView = view;
          blockedMsg = asString(body.message, "message");
        }
        cursor = next;
      }

      expect(
        JSON.stringify(collectedIds) === JSON.stringify(["node-0", "node-1", "node-2"]),
        `expected nodes 0..2 before oversized node 3, got ${JSON.stringify(collectedIds)}`,
      );
      expect(blockedView !== undefined, "expected view.oversized on 4th node");
      const blockedOversized = asRecord(blockedView.oversized);
      expect(
        blockedView.offset === 3 &&
          blockedView.returned === 0 &&
          blockedView.nextOffset === null &&
          blockedView.total === 46 &&
          blockedOversized.offset === 3 &&
          blockedOversized.narrowPath === `${nodesPath}.3` &&
          blockedOversized.type === "object" &&
          blockedOversized.bytes === Buffer.byteLength(JSON.stringify(nodes[3]), "utf8") &&
          blockedOversized.resumeOffset === 4,
        `unexpected oversized view: ${JSON.stringify(blockedView)}`,
      );
      expect(
        blockedMsg.includes(`${nodesPath}.3`) && blockedMsg.includes("offset 4"),
        `oversized message must name narrowPath and resumeOffset: ${blockedMsg}`,
      );

      // Recover oversized node 3 via narrowPath all the way to its nested script string.
      const node3 = await callToolOk(mcp, "kv-get", {
        key: "wf-nodes-oversized",
        path: asString(blockedOversized.narrowPath, "narrowPath"),
      });
      assertWireBounded(node3, "node3 head");
      expect(
        JSON.stringify(JSON.parse(asString(structured(node3).details, "details"))) ===
          JSON.stringify({ id: "node-3", type: "script" }) &&
          asRecord(structured(node3).view).nextOffset === 2,
        `node3 head slice wrong: ${JSON.stringify(structured(node3).view)}`,
      );
      const node3Config = await callToolOk(mcp, "kv-get", {
        key: "wf-nodes-oversized",
        path: `${nodesPath}.3`,
        offset: 2,
      });
      const node3ConfigOversized = asRecord(asRecord(structured(node3Config).view).oversized);
      expect(
        asRecord(structured(node3Config).view).nextOffset === null &&
          node3ConfigOversized.narrowPath === `${nodesPath}.3.config` &&
          node3ConfigOversized.resumeOffset === null,
        `node3 config oversized metadata wrong: ${JSON.stringify(structured(node3Config).view)}`,
      );
      const sourceBlocked = await callToolOk(mcp, "kv-get", {
        key: "wf-nodes-oversized",
        path: `${nodesPath}.3.config`,
        offset: 0,
      });
      const sourcePath = asString(
        asRecord(asRecord(structured(sourceBlocked).view).oversized).narrowPath,
        "source narrowPath",
      );
      expect(sourcePath === `${nodesPath}.3.config.source`, `bad source path: ${sourcePath}`);

      let recoveredScript = "";
      let charCursor: number | null = 0;
      for (let step = 0; step < 10 && charCursor !== null; step++) {
        const chunk = await callToolOk(mcp, "kv-get", {
          key: "wf-nodes-oversized",
          path: sourcePath,
          offset: charCursor,
        });
        assertWireBounded(chunk, `script chunk offset=${charCursor}`);
        recoveredScript += JSON.parse(asString(structured(chunk).details, "details")) as string;
        const next = (asRecord(structured(chunk).view).nextOffset ?? null) as number | null;
        expect(next === null || next > charCursor, `string paging stalled at ${charCursor}`);
        charCursor = next;
      }
      expect(recoveredScript === bigScript, "oversized script recovery must be lossless");
      collectedIds.push("node-3");

      // Resume parent array at resumeOffset (4) and collect the remaining 42 nodes with zero loss.
      let resumeCursor: number | null = Number(blockedOversized.resumeOffset);
      for (let step = 0; step < 30 && resumeCursor !== null; step++) {
        const res = await callToolOk(mcp, "kv-get", {
          key: "wf-nodes-oversized",
          path: nodesPath,
          offset: resumeCursor,
        });
        assertWireBounded(res, `resumed nodes offset=${resumeCursor}`);
        const view = asRecord(structured(res).view);
        expect(view.oversized === undefined, "normal resumed pages must not set oversized");
        const items = JSON.parse(asString(structured(res).details, "details")) as Array<{
          id: string;
        }>;
        collectedIds.push(...items.map((item) => item.id));
        const next = (view.nextOffset ?? null) as number | null;
        expect(next === null || next > resumeCursor, `resumed paging stalled at ${resumeCursor}`);
        resumeCursor = next;
      }
      expect(
        JSON.stringify(collectedIds) === JSON.stringify(nodes.map((n) => n.id)),
        `lossless recovery mismatch: got ${collectedIds.length} of ${nodes.length}`,
      );

      // Edge cases: dotted key, unaddressable keys (empty + >1024), last-item, max-length path, controls.
      const oversizedBlob = "z".repeat(12_000);
      const overMaxKey = "m".repeat(1_030);
      const slashKey = "\\".repeat(511);
      await callToolOk(mcp, "kv-set", {
        key: "oversized-edges",
        value: {
          single: [{ blob: oversizedBlob }],
          dotted: { "a.b": oversizedBlob, tail: "ok" },
          emptyKey: { "": oversizedBlob, after: "kept" },
          overMax: { [overMaxKey]: oversizedBlob, after: "kept-over" },
          emptyArr: [],
        },
      });

      const single = await callToolOk(mcp, "kv-get", {
        key: "oversized-edges",
        path: "single",
        offset: 0,
      });
      assertWireBounded(single, "single oversized");
      const singleView = asRecord(structured(single).view);
      const singleOversized = asRecord(singleView.oversized);
      expect(
        singleView.nextOffset === null &&
          singleOversized.narrowPath === "single.0" &&
          singleOversized.resumeOffset === null &&
          !asString(structured(single).message, "message").includes("resume"),
        `last-item oversized must not suggest resume: ${JSON.stringify(structured(single))}`,
      );

      const dotted = await callToolOk(mcp, "kv-get", {
        key: "oversized-edges",
        path: "dotted",
        offset: 0,
      });
      const dottedOversized = asRecord(asRecord(structured(dotted).view).oversized);
      expect(
        asRecord(structured(dotted).view).nextOffset === null &&
          dottedOversized.narrowPath === "dotted.a\\.b" &&
          dottedOversized.resumeOffset === 1,
        `dotted oversized view wrong: ${JSON.stringify(structured(dotted).view)}`,
      );
      const dottedNarrow = await callToolOk(mcp, "kv-get", {
        key: "oversized-edges",
        path: asString(dottedOversized.narrowPath, "dotted narrowPath"),
        offset: 0,
      });
      expect(
        asRecord(structured(dottedNarrow).view).type === "string",
        "escaped dotted narrowPath must resolve",
      );
      const dottedTail = await callToolOk(mcp, "kv-get", {
        key: "oversized-edges",
        path: "dotted",
        offset: 1,
      });
      expect(
        JSON.stringify(JSON.parse(asString(structured(dottedTail).details, "details"))) ===
          JSON.stringify({ tail: "ok" }),
        "dotted resume must return tail key",
      );

      for (const [edgePath, expectedTail] of [
        ["emptyKey", { after: "kept" }],
        ["overMax", { after: "kept-over" }],
      ] as const) {
        const edge = await callToolOk(mcp, "kv-get", {
          key: "oversized-edges",
          path: edgePath,
          offset: 0,
        });
        assertWireBounded(edge, `unaddressable ${edgePath}`);
        const edgeBody = structured(edge);
        const edgeView = asRecord(edgeBody.view);
        const edgeOversized = asRecord(edgeView.oversized);
        const edgeMsg = asString(edgeBody.message, "message");
        expect(
          edgeView.nextOffset === null &&
            edgeOversized.narrowPath === null &&
            edgeOversized.resumeOffset === 1 &&
            !edgeMsg.includes("continue at view.nextOffset") &&
            edgeMsg.includes("ctx.swarm.kv_get") &&
            edgeMsg.includes("offset 1"),
          `unaddressable ${edgePath} recovery wrong: ${JSON.stringify(edgeBody)}`,
        );
        const edgeResumed = await callToolOk(mcp, "kv-get", {
          key: "oversized-edges",
          path: edgePath,
          offset: 1,
        });
        expect(
          JSON.stringify(JSON.parse(asString(structured(edgeResumed).details, "details"))) ===
            JSON.stringify(expectedTail),
          `unaddressable ${edgePath} resume wrong`,
        );
      }

      const maxKey = "k".repeat(512);
      await callToolOk(mcp, "kv-set", {
        key: maxKey,
        value: { [slashKey]: [{ blob: oversizedBlob }, { ok: true }] },
      });
      const escapedSlashPath = "\\\\".repeat(511);
      const slashBlocked = await callToolOk(mcp, "kv-get", {
        key: maxKey,
        path: escapedSlashPath,
        offset: 0,
      });
      assertWireBounded(slashBlocked, "max-length backslash path");
      const slashOversized = asRecord(asRecord(structured(slashBlocked).view).oversized);
      expect(
        asRecord(structured(slashBlocked).view).nextOffset === null &&
          slashOversized.narrowPath === `${escapedSlashPath}.0` &&
          slashOversized.resumeOffset === 1,
        `slash oversized view wrong: ${JSON.stringify(structured(slashBlocked).view)}`,
      );
      const slashFollowUp = await callToolOk(mcp, "kv-get", {
        key: maxKey,
        path: asString(slashOversized.narrowPath, "slash narrowPath"),
        offset: 0,
      });
      expect(
        asRecord(structured(slashFollowUp).view).type === "object",
        "max-length backslash narrowPath must resolve",
      );

      // Controls: empty array and past-end offset report returned=0, nextOffset=null, no oversized.
      for (const ctrlArgs of [
        { path: "emptyArr", offset: 0 },
        { path: "dotted", offset: 99 },
      ]) {
        const ctrl = await callToolOk(mcp, "kv-get", {
          key: "oversized-edges",
          ...ctrlArgs,
        });
        const ctrlView = asRecord(structured(ctrl).view);
        expect(
          ctrlView.returned === 0 &&
            ctrlView.nextOffset === null &&
            ctrlView.oversized === undefined,
          `control view must not set oversized: ${JSON.stringify(ctrlView)}`,
        );
      }

      // Multibyte UTF-8 paths (repeat 900 and 920): full narrowPath fits once the redundant
      // header is compacted, and both channels expose "special" + resume.
      const longNamespace = `${nsName}-`.padEnd(512, "n");
      for (const repeatCount of [900, 920]) {
        const multiPath = "界".repeat(repeatCount);
        await callToolOk(mcp, "kv-set", {
          key: maxKey,
          value: { [multiPath]: { special: bigScript, tail: "ok" } },
        });
        const multiBlocked = await callToolOk(mcp, "kv-get", {
          key: maxKey,
          path: multiPath,
          offset: 0,
        });
        assertWireBounded(multiBlocked, `multibyte ${repeatCount} blocked`);
        const multiView = asRecord(structured(multiBlocked).view);
        const multiOversized = asRecord(multiView.oversized);
        expect(
          multiView.path === multiPath &&
            multiView.type === "object" &&
            multiView.total === 2 &&
            multiView.offset === 0 &&
            multiView.returned === 0 &&
            multiView.nextOffset === null &&
            multiOversized.offset === 0 &&
            multiOversized.narrowPath === `${multiPath}.special` &&
            multiOversized.type === "string" &&
            multiOversized.resumeOffset === 1,
          `multibyte ${repeatCount} oversized view wrong: ${JSON.stringify(multiView)}`,
        );
        const multiText = toolText(multiBlocked);
        expect(
          multiText.includes(`${multiPath}.special`) &&
            multiText.includes("offset 1") &&
            !multiText.includes("view.oversized.narrowPath"),
          `multibyte ${repeatCount} text recovery wrong: ${multiText.slice(0, 300)}`,
        );

        const multiRecovered = await callToolOk(mcp, "kv-get", {
          key: maxKey,
          path: `${multiPath}.special`,
          offset: 0,
        });
        assertWireBounded(multiRecovered, `multibyte ${repeatCount} recovered`);
        const multiRecView = asRecord(structured(multiRecovered).view);
        expect(
          multiRecView.type === "string" &&
            multiRecView.total === bigScript.length &&
            multiRecView.offset === 0 &&
            Number(multiRecView.returned) > 0 &&
            Number(multiRecView.nextOffset) > 0 &&
            /^s+$/.test(JSON.parse(asString(structured(multiRecovered).details, "details"))),
          `multibyte ${repeatCount} narrow recovery wrong: ${JSON.stringify(multiRecView)}`,
        );

        const multiResumed = await callToolOk(mcp, "kv-get", {
          key: maxKey,
          path: multiPath,
          offset: 1,
        });
        assertWireBounded(multiResumed, `multibyte ${repeatCount} resumed`);
        expect(
          asRecord(structured(multiResumed).view).nextOffset === null &&
            JSON.stringify(JSON.parse(asString(structured(multiResumed).details, "details"))) ===
              JSON.stringify({ tail: "ok" }),
          `multibyte ${repeatCount} resume wrong`,
        );
      }

      // Max-overhead multibyte path (512-byte namespace + 512-byte key + 3,045-byte path):
      // structured keeps full narrowPath while text falls back to appending the escaped child segment.
      const maxMultiPath = "界".repeat(1_015);
      await callToolOk(mcp, "kv-set", {
        namespace: longNamespace,
        key: maxKey,
        value: { [maxMultiPath]: { "a.b": bigScript, tail: "ok" } },
      });
      const maxMultiBlocked = await callToolOk(mcp, "kv-get", {
        namespace: longNamespace,
        key: maxKey,
        path: maxMultiPath,
        offset: 0,
      });
      assertWireBounded(maxMultiBlocked, "max-overhead multibyte blocked");
      const maxMultiView = asRecord(structured(maxMultiBlocked).view);
      const maxMultiOversized = asRecord(maxMultiView.oversized);
      expect(
        maxMultiView.nextOffset === null &&
          maxMultiOversized.offset === 0 &&
          maxMultiOversized.narrowPath === `${maxMultiPath}.a\\.b` &&
          maxMultiOversized.type === "string" &&
          maxMultiOversized.resumeOffset === 1,
        `max-overhead multibyte view wrong: ${JSON.stringify(maxMultiView)}`,
      );
      const maxMultiText = toolText(maxMultiBlocked);
      expect(
        maxMultiText.includes('".a\\.b"') &&
          maxMultiText.includes("offset 1") &&
          !maxMultiText.includes("view.oversized.narrowPath"),
        `max-overhead multibyte text wrong: ${maxMultiText.slice(0, 300)}`,
      );
      const maxMultiRecovered = await callToolOk(mcp, "kv-get", {
        namespace: longNamespace,
        key: maxKey,
        path: `${maxMultiPath}.a\\.b`,
        offset: 0,
      });
      assertWireBounded(maxMultiRecovered, "max-overhead multibyte recovered");
      expect(
        Number(asRecord(structured(maxMultiRecovered).view).returned) > 0,
        "max-overhead multibyte recovery returned 0 chars",
      );
      const maxMultiResumed = await callToolOk(mcp, "kv-get", {
        namespace: longNamespace,
        key: maxKey,
        path: maxMultiPath,
        offset: 1,
      });
      assertWireBounded(maxMultiResumed, "max-overhead multibyte resumed");
      expect(
        JSON.stringify(JSON.parse(asString(structured(maxMultiResumed).details, "details"))) ===
          JSON.stringify({ tail: "ok" }),
        "max-overhead multibyte resume wrong",
      );

      // JSON-escaped double-quote path with max key + namespace stays bounded with full recovery.
      const quotedPath = '"'.repeat(920);
      await callToolOk(mcp, "kv-set", {
        namespace: longNamespace,
        key: maxKey,
        value: { [quotedPath]: { special: bigScript, tail: "ok" } },
      });
      const quotedBlocked = await callToolOk(mcp, "kv-get", {
        namespace: longNamespace,
        key: maxKey,
        path: quotedPath,
        offset: 0,
      });
      assertWireBounded(quotedBlocked, "quoted path blocked");
      const quotedOversized = asRecord(asRecord(structured(quotedBlocked).view).oversized);
      expect(
        quotedOversized.narrowPath === `${quotedPath}.special` &&
          quotedOversized.resumeOffset === 1,
        `quoted path oversized wrong: ${JSON.stringify(quotedOversized)}`,
      );
      const quotedText = toolText(quotedBlocked);
      expect(
        quotedText.includes("special") &&
          quotedText.includes("offset 1") &&
          !quotedText.includes("view.oversized.narrowPath"),
        `quoted path text wrong: ${quotedText.slice(0, 300)}`,
      );

      // 6-byte JSON-escaped control-char path (\u0001 x 900 = 5,400 JSON bytes):
      // structured drops narrowPath while both channels surface child segment, unbounded hint, and resume;
      // narrowed recovery and offset resume stay within the cap via compact headers.
      const ctrlPath = String.fromCharCode(1).repeat(900);
      await callToolOk(mcp, "kv-set", {
        key: maxKey,
        value: { [ctrlPath]: { special: bigScript, tail: "ok" } },
      });
      const ctrlBlocked = await callToolOk(mcp, "kv-get", {
        key: maxKey,
        path: ctrlPath,
        offset: 0,
      });
      assertWireBounded(ctrlBlocked, "control-char path blocked");
      const ctrlBlockedView = asRecord(structured(ctrlBlocked).view);
      const ctrlBlockedOversized = asRecord(ctrlBlockedView.oversized);
      expect(
        ctrlBlockedView.nextOffset === null &&
          ctrlBlockedOversized.offset === 0 &&
          ctrlBlockedOversized.narrowPath === null &&
          ctrlBlockedOversized.type === "string" &&
          ctrlBlockedOversized.resumeOffset === 1,
        `control-char path oversized view wrong: ${JSON.stringify(ctrlBlockedView)}`,
      );
      const ctrlBlockedText = toolText(ctrlBlocked);
      expect(
        ctrlBlockedText.includes('".special"') &&
          ctrlBlockedText.includes("ctx.swarm.kv_get") &&
          ctrlBlockedText.includes("offset 1") &&
          !ctrlBlockedText.includes("view.oversized.narrowPath"),
        `control-char path text wrong: ${ctrlBlockedText.slice(0, 300)}`,
      );
      const ctrlRecovered = await callToolOk(mcp, "kv-get", {
        key: maxKey,
        path: `${ctrlPath}.special`,
        offset: 0,
      });
      assertWireBounded(ctrlRecovered, "control-char path recovered");
      const ctrlRecView = asRecord(structured(ctrlRecovered).view);
      expect(
        ctrlRecView.type === "string" &&
          Number(ctrlRecView.returned) > 0 &&
          Number(ctrlRecView.nextOffset) > 0,
        `control-char path recovery wrong: ${JSON.stringify(ctrlRecView)}`,
      );
      const ctrlResumed = await callToolOk(mcp, "kv-get", {
        key: maxKey,
        path: ctrlPath,
        offset: 1,
      });
      assertWireBounded(ctrlResumed, "control-char path resumed");
      expect(
        asRecord(structured(ctrlResumed).view).nextOffset === null &&
          JSON.stringify(JSON.parse(asString(structured(ctrlResumed).details, "details"))) ===
            JSON.stringify({ tail: "ok" }),
        "control-char path resume wrong",
      );

      // Root oversized entry whose child key alone is 5,400 JSON bytes: structured keeps
      // narrowPath while text falls back to unbounded/script recovery.
      await callToolOk(mcp, "kv-set", {
        key: maxKey,
        value: { [ctrlPath]: bigScript, tail: "ok" },
      });
      const ctrlRootBlocked = await callToolOk(mcp, "kv-get", {
        key: maxKey,
        offset: 0,
      });
      assertWireBounded(ctrlRootBlocked, "control-char root blocked");
      const ctrlRootView = asRecord(structured(ctrlRootBlocked).view);
      const ctrlRootOversized = asRecord(ctrlRootView.oversized);
      expect(
        ctrlRootView.nextOffset === null &&
          ctrlRootOversized.offset === 0 &&
          ctrlRootOversized.narrowPath === ctrlPath &&
          ctrlRootOversized.type === "string" &&
          ctrlRootOversized.resumeOffset === 1,
        `control-char root view wrong: ${JSON.stringify(ctrlRootView)}`,
      );
      const ctrlRootText = toolText(ctrlRootBlocked);
      expect(
        ctrlRootText.includes("ctx.swarm.kv_get") &&
          ctrlRootText.includes("offset 1") &&
          !ctrlRootText.includes("view.oversized.narrowPath"),
        `control-char root text wrong: ${ctrlRootText.slice(0, 300)}`,
      );
      const ctrlRootRecovered = await callToolOk(mcp, "kv-get", {
        key: maxKey,
        path: ctrlPath,
        offset: 0,
      });
      assertWireBounded(ctrlRootRecovered, "control-char root recovered");
      expect(
        Number(asRecord(structured(ctrlRootRecovered).view).returned) > 0,
        "control-char root recovery returned 0 chars",
      );
      const ctrlRootResumed = await callToolOk(mcp, "kv-get", {
        key: maxKey,
        offset: 1,
      });
      assertWireBounded(ctrlRootResumed, "control-char root resumed");
      expect(
        JSON.stringify(JSON.parse(asString(structured(ctrlRootResumed).details, "details"))) ===
          JSON.stringify({ tail: "ok" }),
        "control-char root resume wrong",
      );

      // Unaddressable (empty key) under a 5,400-byte JSON-escaped path stays within the cap.
      await callToolOk(mcp, "kv-set", {
        key: maxKey,
        value: { [ctrlPath]: { "": bigScript, tail: "ok" } },
      });
      const ctrlUnaddressable = await callToolOk(mcp, "kv-get", {
        key: maxKey,
        path: ctrlPath,
        offset: 0,
      });
      assertWireBounded(ctrlUnaddressable, "control-char unaddressable");
      const ctrlUnaddrOversized = asRecord(asRecord(structured(ctrlUnaddressable).view).oversized);
      expect(
        ctrlUnaddrOversized.offset === 0 &&
          ctrlUnaddrOversized.narrowPath === null &&
          ctrlUnaddrOversized.resumeOffset === 1,
        `control-char unaddressable oversized wrong: ${JSON.stringify(ctrlUnaddrOversized)}`,
      );
      const ctrlUnaddrText = toolText(ctrlUnaddressable);
      expect(
        ctrlUnaddrText.includes("ctx.swarm.kv_get") && ctrlUnaddrText.includes("offset 1"),
        `control-char unaddressable text wrong: ${ctrlUnaddrText.slice(0, 300)}`,
      );
      const ctrlUnaddrResumed = await callToolOk(mcp, "kv-get", {
        key: maxKey,
        path: ctrlPath,
        offset: 1,
      });
      assertWireBounded(ctrlUnaddrResumed, "control-char unaddressable resumed");
      expect(
        JSON.stringify(JSON.parse(asString(structured(ctrlUnaddrResumed).details, "details"))) ===
          JSON.stringify({ tail: "ok" }),
        "control-char unaddressable resume wrong",
      );

      // Compact scalar and empty-page fallbacks under a 512-char key + 5,400-byte JSON-escaped path:
      // without the compact fallbacks at kv-get.ts scalar/empty branches, structured bytes exceed 12 KB.
      await callToolOk(mcp, "kv-set", {
        key: maxKey,
        value: { [ctrlPath]: 17 },
      });
      const ctrlScalar = await callToolOk(mcp, "kv-get", {
        key: maxKey,
        path: ctrlPath,
      });
      assertWireBounded(ctrlScalar, "control-char compact scalar");
      const ctrlScalarView = asRecord(structured(ctrlScalar).view);
      expect(
        ctrlScalarView.path === ctrlPath &&
          ctrlScalarView.type === "number" &&
          ctrlScalarView.total === undefined &&
          JSON.parse(asString(structured(ctrlScalar).details, "details")) === 17 &&
          toolText(ctrlScalar).includes("17"),
        `control-char scalar view wrong: ${JSON.stringify(structured(ctrlScalar))}`,
      );

      await callToolOk(mcp, "kv-set", {
        key: maxKey,
        value: { [ctrlPath]: [] },
      });
      const ctrlEmpty = await callToolOk(mcp, "kv-get", {
        key: maxKey,
        path: ctrlPath,
      });
      assertWireBounded(ctrlEmpty, "control-char compact empty array");
      const ctrlEmptyView = asRecord(structured(ctrlEmpty).view);
      expect(
        ctrlEmptyView.path === ctrlPath &&
          ctrlEmptyView.type === "array" &&
          ctrlEmptyView.total === 0 &&
          ctrlEmptyView.returned === 0 &&
          ctrlEmptyView.nextOffset === null &&
          ctrlEmptyView.oversized === undefined &&
          JSON.stringify(JSON.parse(asString(structured(ctrlEmpty).details, "details"))) === "[]" &&
          toolText(ctrlEmpty).includes("[]"),
        `control-char empty array view wrong: ${JSON.stringify(structured(ctrlEmpty))}`,
      );
    });
  },
};
