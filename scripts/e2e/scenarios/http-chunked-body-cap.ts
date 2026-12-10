// A route's body cap also holds for a chunked upload, which carries no Content-Length.
// The public script endpoint refuses an args body over 1 MiB and POST /api/pages a page
// body over 5 MiB, both with 413, and the page is not stored. A small chunked body still
// reaches each route, so the 413 comes from the cap, not from the transfer encoding.
import { sql } from "../db";
import { asRecord, asString, expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { registerAgent, upsertScript } from "./script-helpers";

const SCRIPT_ARGS_MAX_BYTES = 1024 * 1024;
const PAGE_BODY_MAX_BYTES = 5 * 1024 * 1024;

/** POST `body` as a stream, so the request goes out chunked with no Content-Length. */
async function postChunked(
  ctx: ScenarioContext,
  path: string,
  headers: Record<string, string>,
  body: string,
): Promise<{ status: number; text: string }> {
  const bytes = new TextEncoder().encode(body);
  const started = performance.now();
  const response = await fetch(`${ctx.baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
    duplex: "half",
    signal: AbortSignal.timeout(30_000),
  } as RequestInit);
  const text = await response.text();
  ctx.recordHttpCall("POST", path, response.status, performance.now() - started);
  return { status: response.status, text };
}

function expectTooLarge(called: { status: number; text: string }, label: string): void {
  expect(
    called.status === 413 && called.text.includes("Payload too large"),
    `${label}: expected 413, got ${called.status} ${called.text.slice(0, 200)}`,
  );
}

export const httpChunkedBodyCap: Scenario = {
  name: "http-chunked-body-cap",
  order: 644.7,
  async run(ctx) {
    const agentId = await registerAgent(ctx, "chunked-cap");

    // ── public script endpoint, no auth ──
    const script = await upsertScript(ctx, agentId, {
      name: `e2e-chunked-cap-${ctx.nonce}`,
      source: "export default async function (args: any) { return { n: args?.n ?? null }; }",
    });
    const created = await ctx.api("POST", `/api/scripts/${script.id}/apis`, {
      body: { authMode: "none", label: "chunked-cap", agentId },
    });
    expectStatus(created, [201], "create a no-auth endpoint");
    const endpointPath = `/api/x/script/${asString(asRecord(created.json).id, "endpoint id")}`;

    // The body parsed and reached the runner: the 200 envelope, not invalid_json or 413.
    const small = await postChunked(ctx, endpointPath, {}, JSON.stringify({ n: 3 }));
    const smallError = small.status === 200 ? asRecord(JSON.parse(small.text)).error : undefined;
    expect(
      small.status === 200 && (smallError === null || asRecord(smallError).type !== "invalid_json"),
      `a small chunked body reaches the script: ${small.status} ${small.text.slice(0, 200)}`,
    );
    const oversizedArgs = JSON.stringify({ n: 1, pad: "x".repeat(SCRIPT_ARGS_MAX_BYTES) });
    expectTooLarge(
      await postChunked(ctx, endpointPath, {}, oversizedArgs),
      "chunked script args over 1 MiB",
    );

    // ── pages ──
    const pageHeaders = { Authorization: `Bearer ${ctx.apiKey}`, "X-Agent-ID": agentId };
    const page = (slug: string, body: string) =>
      JSON.stringify({ slug, title: `chunked ${ctx.nonce}`, contentType: "text/html", body });
    const pageId = (slug: string) =>
      ctx.db.get<{ id: string }>(
        sql`SELECT id FROM pages WHERE slug = ${slug} AND "agentId" = ${agentId}`,
      )?.id;

    const keptSlug = `chunked-ok-${ctx.nonce}`;
    const kept = await postChunked(ctx, "/api/pages", pageHeaders, page(keptSlug, "<p>ok</p>"));
    expect(
      kept.status === 201 && pageId(keptSlug) !== undefined,
      `a small chunked page is stored: ${kept.status} ${kept.text.slice(0, 200)}`,
    );

    const bigSlug = `chunked-big-${ctx.nonce}`;
    expectTooLarge(
      await postChunked(
        ctx,
        "/api/pages",
        pageHeaders,
        page(bigSlug, "x".repeat(PAGE_BODY_MAX_BYTES)),
      ),
      "chunked page body over 5 MiB",
    );
    expect(pageId(bigSlug) === undefined, "the oversized chunked page is not stored");
  },
};
