// Local server of the review tool:
//   bun serve.ts <path to config.js> [--port 4680]
// It serves the page, the config and the videos that the config names. It is the only writer of
// feedback-<version>.json in the folder of the config, and it writes no other file. Two clients write:
// - the page sends its full list with the `rev` that it read last. A list on an old `rev` gets 409 and the
//   file back: the page merges and sends again.
// - comment.ts (agents) sends one change: add, reply, resolve, reopen, move or carry.
// Each write adds 1 to `rev` in the file. See README.md.
import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  applyOp, badVersion, emptyFeedback, feedbackPath, finish, OpError, readConfig, readFeedback, revOf, toText, writeAtomic,
  type Feedback, type Op,
} from "./feedback.ts";

const USAGE = "Usage: bun serve.ts <path to config.js> [--port 4680]";
const args = process.argv.slice(2);
const portAt = args.indexOf("--port");
const PORT = portAt >= 0 ? Number(args.splice(portAt, 2)[1]) : 4680;
const CONFIG = args[0] ? resolve(args[0]) : "";
if (!CONFIG || !Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error(USAGE);
  process.exit(1);
}
if (!existsSync(CONFIG) || !statSync(CONFIG).isFile()) {
  console.error(`No config file at ${CONFIG}\n${USAGE}`);
  process.exit(1);
}
const PAGE = join(import.meta.dir, "index.html");
const ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);
// API 2: rev, merge on 409, and changes from comment.ts. The page and comment.ts check it.
// X-Review-Config tells comment.ts which config this server writes for.
const HEADERS = { "Cache-Control": "no-store", "X-Review-Config": encodeURIComponent(CONFIG) };
const API = 2;

const json = (body: Record<string, unknown>, status = 200) => Response.json({ tool: "video-review", api: API, ...body }, { status, headers: HEADERS });
const fail = (status: number, error: string, more: Record<string, unknown> = {}) => json({ error, ...more }, status);

/** The only path this server writes: feedback-<version>.json in the folder of the config. */
function feedbackFile(version: string | null): { file: string } | { error: Response } {
  const bad = badVersion(version);
  if (bad) return { error: fail(400, bad) };
  const cfg = readConfig(CONFIG);
  if (!cfg.sources.some(s => s.version === version)) return { error: fail(404, `The config has no version "${version}".`) };
  return { file: feedbackPath(cfg, version as string) };
}

function getFeedback(file: string): Response {
  const data = readFeedback(file);   // throws when the file is not a review export
  return json({ file, data, rev: revOf(data) });
}

let writes: Promise<unknown> = Promise.resolve();   // one write at a time, in the order of arrival
function queue(fn: () => Promise<Response>): Promise<Response> {
  const run = writes.then(fn);
  writes = run.catch(() => {});
  return run;
}

async function save(file: string, data: Feedback, rev: number): Promise<number> {
  data.rev = rev + 1;
  await writeAtomic(file, toText(data));
  return data.rev;
}

/** The page sends its full list. `base`: the rev that the page read last. */
async function putFeedback(file: string, version: string, base: string | null, body: string): Promise<Response> {
  let data: Feedback;
  try {
    data = JSON.parse(body);
  } catch {
    return fail(400, "The body is not JSON.");
  }
  if (!data || !Array.isArray(data.comments) || data.version !== version) return fail(400, "The body is not a review export of this version.");
  let disk: Feedback | null;
  try {
    disk = readFeedback(file);
  } catch (e) {
    return fail(409, (e as Error).message, { file });   // a file that this server cannot read is kept as it is
  }
  const rev = revOf(disk);
  if (base == null) {
    // A page from before API 2 does not merge. It can write only a file that no agent has changed.
    if (rev > 0) return fail(409, "The file has changes from another writer. Reload the page.", { file });
  } else if (Number(base) !== rev) {
    return fail(409, "The file changed. Merge and send again.", { file, conflict: true, data: disk, rev });
  }
  const kept = disk?.comments.length ?? 0;
  // A list with no comments never replaces a file that has comments.
  if (data.comments.length === 0 && kept > 0) {
    return fail(409, `The file keeps its ${kept} comments. An empty list does not replace them.`, { file, kept });
  }
  return json({ file, comments: data.comments.length, rev: await save(file, data, rev) });
}

/** comment.ts sends one change. */
async function postChange(file: string, version: string, body: string): Promise<Response> {
  let op: Op;
  try {
    op = JSON.parse(body);
  } catch {
    return fail(400, "The body is not JSON.");
  }
  const cfg = readConfig(CONFIG);
  try {
    const data = readFeedback(file) ?? emptyFeedback(cfg, version);
    const rev = revOf(data);
    const result = applyOp(data, op, v => readFeedback(feedbackPath(cfg, v)));
    finish(data);
    return json({ file, ...result, rev: await save(file, data, rev) });
  } catch (e) {
    return fail(e instanceof OpError ? e.status : 409, (e as Error).message, { file });
  }
}

/** A file with HTTP range support, so that the video can seek. */
function sendFile(req: Request, path: string): Response {
  if (!existsSync(path) || !statSync(path).isFile()) return fail(404, "Not found");
  const file = Bun.file(path);
  const size = file.size;
  const headers: Record<string, string> = { ...HEADERS, "Accept-Ranges": "bytes", "Content-Type": file.type };
  const range = req.headers.get("range");
  if (!range) return new Response(file, { headers });
  const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  let start = m && m[1] ? Number(m[1]) : NaN;
  let end = m && m[2] ? Number(m[2]) : size - 1;
  if (m && !m[1] && m[2]) {   // "bytes=-N": the last N bytes
    start = Math.max(0, size - Number(m[2]));
    end = size - 1;
  }
  end = Math.min(end, size - 1);
  if (!m || Number.isNaN(start) || start > end) {
    return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${size}` } });
  }
  return new Response(file.slice(start, end + 1), {
    status: 206,
    headers: { ...headers, "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": String(end - start + 1) },
  });
}

async function handle(req: Request): Promise<Response> {
  const url = new URL(req.url);
  // Only a page of this server (or comment.ts, which sends no Origin) can talk to it.
  if (!ORIGINS.has(`http://${req.headers.get("host")}`)) return fail(403, `Open the page at http://127.0.0.1:${PORT}/`);
  const origin = req.headers.get("origin");
  if (origin && !ORIGINS.has(origin)) return fail(403, "This origin cannot use the review server.");

  if (url.pathname === "/api/feedback" || url.pathname === "/api/feedback/change") {
    const version = url.searchParams.get("version");
    const target = feedbackFile(version);
    if ("error" in target) return target.error;
    const v = version as string;
    if (url.pathname === "/api/feedback/change") {
      if (req.method !== "POST") return fail(405, "Use POST.");
      const body = await req.text();
      return queue(() => postChange(target.file, v, body));
    }
    if (req.method === "GET") return getFeedback(target.file);
    if (req.method !== "PUT") return fail(405, "Use GET or PUT.");
    const body = await req.text();
    return queue(() => putFeedback(target.file, v, url.searchParams.get("base"), body));
  }

  if (req.method !== "GET" && req.method !== "HEAD") return fail(405, "Use GET.");
  if (url.pathname === "/" || url.pathname === "/index.html") {
    if (url.searchParams.get("config")) return sendFile(req, PAGE);
    return new Response(null, { status: 302, headers: { ...HEADERS, Location: `/?config=${encodeURIComponent("/fs" + CONFIG)}` } });
  }
  // /fs/<absolute path>: only the config file and the videos that it names.
  if (url.pathname.startsWith("/fs/")) {
    let path = "";
    try {
      path = resolve(decodeURIComponent(url.pathname.slice(3)));
    } catch {
      return fail(400, "Bad path");
    }
    const cfg = readConfig(CONFIG);
    if (path === CONFIG || cfg.sources.some(s => s.src === path)) return sendFile(req, path);
  }
  return fail(404, "Not found");
}

const first = readConfig(CONFIG);   // stops here with the error when the config does not run
for (const s of first.sources) if (!existsSync(s.src)) console.warn(`Missing: ${s.src}`);

try {
  Bun.serve({
    hostname: "127.0.0.1",
    port: PORT,
    idleTimeout: 255,
    maxRequestBodySize: 32 * 1024 * 1024,
    fetch: req => handle(req).catch(e => fail(500, e instanceof Error ? e.message : String(e))),
  });
} catch (e) {
  console.error(`Cannot listen on 127.0.0.1:${PORT} (${e instanceof Error ? e.message : e}). Stop the other server or pass --port.`);
  process.exit(1);
}
console.log(`Review page: http://127.0.0.1:${PORT}/`);
console.log(`Comments go to ${join(first.dir, "feedback-<version>.json")} (versions: ${first.sources.map(s => s.version).join(", ") || "none"})`);
console.log("Ctrl+C stops the server.");
