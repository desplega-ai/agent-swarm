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

    // The repo routes answer through json(), so they cover the 1 KiB threshold there.
    const viaJson = async (path: string) => {
      const response = await fetch(`${ctx.baseUrl}${path}`, {
        headers: { Authorization: `Bearer ${ctx.apiKey}`, "Accept-Encoding": "gzip" },
        decompress: false,
      } as RequestInit);
      ctx.recordHttpCall("GET", path.split("?")[0] ?? path, response.status);
      expect(response.status === 200, `GET ${path} returns 200 (got ${response.status})`);
      return {
        encoding: response.headers.get("content-encoding"),
        raw: Buffer.from(await response.arrayBuffer()),
      };
    };
    const small = await viaJson(`/api/repos?name=no-such-repo-${ctx.nonce}`);
    expect(
      small.encoding === null && small.raw.length < 1024,
      `a json() body under 1 KiB goes out plain (${small.encoding}, ${small.raw.length} bytes)`,
    );
    expect(
      JSON.stringify(JSON.parse(small.raw.toString())) === '{"repos":[]}',
      "the plain small body is readable JSON",
    );
    const review = "r".repeat(8000);
    const repo = await ctx.api("POST", "/api/repos", {
      body: {
        url: `https://github.com/http-edge/${ctx.nonce}`,
        name: `http-edge-${ctx.nonce}`,
        guidelines: { prChecks: [], mergeChecks: [], review: [review] },
      },
    });
    expectStatus(repo, [201], "create a repo with a large body");
    const repoId = String(asRecord(repo.json).id);
    try {
      const large = await viaJson(`/api/repos/${repoId}`);
      expect(
        large.encoding === "gzip",
        `a json() body over 1 KiB is gzipped (got ${large.encoding})`,
      );
      const body = asRecord(JSON.parse(gunzipSync(large.raw).toString()));
      expect(
        (asRecord(body.guidelines).review as string[])[0] === review && large.raw.length < 1024,
        `the gzipped json() body decodes to the repo and shrinks (${large.raw.length} bytes)`,
      );
    } finally {
      await ctx.api("DELETE", `/api/repos/${repoId}`);
    }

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
