/**
 * Test-only Worker: the smallest Turso primary an embedded replica syncs with.
 * It runs off the main thread because the native client blocks that thread
 * while it waits for a response. Post `{ path, status }` to make requests under
 * `path` fail with `status`, or `{}` to answer normally.
 */
import { Database } from "bun:sqlite";

declare const self: Worker;

const source = new Database(":memory:");
source.exec("CREATE TABLE marker (x); INSERT INTO marker VALUES ('from-primary')");
const exported = source.serialize();

let failure: { path?: string; status?: number } = {};

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const { pathname } = new URL(req.url);
    if (failure.path && pathname.startsWith(failure.path)) {
      return new Response("<html>disk I/O error</html>", { status: failure.status });
    }
    if (pathname === "/info") return Response.json({ current_generation: 1 });
    if (pathname.startsWith("/export/")) return new Response(exported);
    // No frames after the export: the client reads a 400 as "up to date".
    if (pathname.startsWith("/sync/")) return Response.json({ generation: 1 }, { status: 400 });
    // Writes and PRAGMAs run on the primary. The schema DDL returns no columns;
    // `PRAGMA journal_mode` does, so the client reads its row through a cursor.
    const cols = [{ name: "journal_mode", decltype: null }];
    if (pathname === "/v3/cursor") {
      const entries = [
        { baton: null, base_url: null },
        { type: "step_begin", step: 0, cols },
        { type: "row", row: [{ type: "text", value: "wal" }] },
        { type: "step_end", affected_row_count: 0, last_insert_rowid: null },
      ];
      return new Response(entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
    }
    const { requests } = (await req.json()) as { requests: { type: string; sql?: string }[] };
    const written = { cols: [], rows: [], affected_row_count: 0, last_insert_rowid: null };
    const batch = { step_results: [written], step_errors: [null] };
    const results = requests.map(({ type, sql }) => {
      if (type === "get_autocommit") return { type, is_autocommit: true };
      if (type === "batch") return { type, result: batch };
      const returns = sql?.startsWith("PRAGMA") ? cols : [];
      return {
        type,
        result: { params: [], cols: returns, is_explain: false, is_readonly: false },
      };
    });
    return Response.json({
      baton: null,
      base_url: null,
      results: results.map((response) => ({ type: "ok", response })),
    });
  },
});

self.onmessage = (event: MessageEvent) => {
  failure = event.data;
  postMessage("ready");
};
postMessage(server.port);
