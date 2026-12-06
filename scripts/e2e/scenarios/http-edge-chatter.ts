import { gunzipSync } from "node:zlib";
import { asRecord, expect, expectStatus } from "../http";
import type { Scenario } from "../run";
import { registerAgent } from "./platform-helpers";

// The HTTP edge of worker chatter: JSON bodies over 1 KB go out gzipped when the
// client allows it, preflights are cacheable, and the runner's cancel poll can ask
// for task IDs only instead of every cancelled task body.

const ORIGIN = "https://app.agent-swarm.dev";

export const httpEdgeChatter: Scenario = {
  name: "http-edge-chatter",
  order: 646.5,
  async run(ctx) {
    // ── gzip ─────────────────────────────────────────────────────────────────
    const openapi = (acceptEncoding: string) =>
      fetch(`${ctx.baseUrl}/openapi.json`, {
        headers: { "Accept-Encoding": acceptEncoding },
        decompress: false,
      } as RequestInit);
    const zipped = await openapi("gzip, deflate, br");
    expect(zipped.status === 200, `openapi.json returns 200 (got ${zipped.status})`);
    expect(
      zipped.headers.get("content-encoding") === "gzip",
      "openapi.json is gzipped for a gzip client",
    );
    expect(
      zipped.headers.get("vary")?.includes("Accept-Encoding"),
      "a gzipped body varies on Accept-Encoding",
    );
    const raw = Buffer.from(await zipped.arrayBuffer());
    const plain = gunzipSync(raw);
    expect(
      typeof asRecord(JSON.parse(plain.toString())).openapi === "string",
      "the gunzipped body is the OpenAPI spec",
    );
    expect(
      raw.length < plain.length / 5,
      `openapi.json shrinks on the wire (${raw.length} of ${plain.length} bytes)`,
    );

    for (const refused of ["identity", "gzip;q=0, br", "*;q=0"]) {
      const response = await openapi(refused);
      expect(
        response.headers.get("content-encoding") === null,
        `Accept-Encoding "${refused}" gets a plain body`,
      );
      expect(
        typeof asRecord(await response.json()).openapi === "string",
        `the plain body for "${refused}" is the spec`,
      );
    }
    const wildcard = await openapi("*");
    expect(wildcard.headers.get("content-encoding") === "gzip", `Accept-Encoding "*" allows gzip`);
    expect(
      gunzipSync(Buffer.from(await wildcard.arrayBuffer())).equals(plain),
      "a repeat gzip request gets the same spec bytes (cached compression)",
    );

    // ── preflight cache ──────────────────────────────────────────────────────
    const preflight = await fetch(`${ctx.baseUrl}/ping`, {
      method: "OPTIONS",
      headers: {
        Origin: ORIGIN,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization",
      },
    });
    expect(preflight.status === 204, `preflight returns 204 (got ${preflight.status})`);
    expect(
      preflight.headers.get("access-control-allow-origin") === ORIGIN,
      "the preflight echoes the allowlisted origin",
    );
    expect(
      preflight.headers.get("access-control-max-age") === "7200",
      "the preflight is cacheable for 2 h",
    );

    // ── cancelled task IDs only ──────────────────────────────────────────────
    const agentId = await registerAgent(ctx, "chatter");
    const created = await ctx.api("POST", "/api/tasks", {
      body: {
        task: `chatter cancel ${ctx.nonce}`,
        agentId,
        routingReason: "human_pinned",
        source: "api",
      },
    });
    expectStatus(created, [201], "create a task to cancel");
    const taskId = String(asRecord(created.json).id);
    expectStatus(
      await ctx.api("POST", `/api/tasks/${taskId}/cancel`, { body: { reason: "chatter e2e" } }),
      [200],
      "cancel the task",
    );

    const ids = await ctx.api("GET", "/cancelled-tasks?fields=id", { agentId });
    expectStatus(ids, [200], "cancelled task IDs");
    expect(
      JSON.stringify(ids.json) === JSON.stringify({ cancelled: [{ id: taskId }] }),
      `fields=id returns only the ID (got ${ids.text.slice(0, 200)})`,
    );
    const full = await ctx.api("GET", "/cancelled-tasks", { agentId });
    expectStatus(full, [200], "cancelled tasks");
    const rows = asRecord(full.json).cancelled as Record<string, unknown>[];
    expect(
      rows.length === 1 &&
        rows[0]?.id === taskId &&
        rows[0]?.task === `chatter cancel ${ctx.nonce}`,
      "the unfiltered response keeps the full task row",
    );
  },
};
