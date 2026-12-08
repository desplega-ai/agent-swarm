// Comments from agents in feedback-<version>.json:
//   bun comment.ts <config.js> <version> <command> [flags]
// With serve.ts up for this config, the change goes through the server (the page merges it). Without a server,
// this script writes the file. See README.md, "Comments from agents".
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  applyOp, badVersion, feedbackPath, finish, idOf, OpError, readConfig, readFeedback, revOf, toText, writeAtomic, emptyFeedback,
  type Comment, type Feedback, type Op,
} from "./feedback.ts";

const USAGE = `Usage: bun comment.ts <config.js> <version> <command> [flags]

Commands:
  list [--open] [--json]           the comments with id, author, state and replies
  add --in <time> [--out <time>] --text <text>
  reply <ref> --text <text>
  resolve <ref>                    rule: resolve only your own comments. Reply on the others.
  reopen <ref>
  move <ref> --in <time> [--out <time>]   without --out the length stays
  carry --from <version>           copy the open comments of that version (with replies), once

<ref>: a comment id (c7k2p) or its number (#3). <time>: 1:23.50, 83.5 (seconds) or f2004 (frame).
--text -  reads the text from stdin.
--author <name>  default: $VIDEO_REVIEW_AUTHOR or "agent". Use "agent (session 4)" when threads work in parallel.
--port <n>       the port of serve.ts (default 4680).`;

function die(msg: string): never {
  console.error(msg);
  process.exit(1);
}

// ---- arguments ----
const argv = process.argv.slice(2);
const flags: Record<string, string | true> = {};
const pos: string[] = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i] as string;
  if (a === "-h" || a === "--help") { console.log(USAGE); process.exit(0); }
  if (a.startsWith("--")) {
    const k = a.slice(2), next = argv[i + 1];
    if (["open", "json"].includes(k)) flags[k] = true;
    else if (next === undefined) die(`--${k} needs a value.\n\n${USAGE}`);
    else { flags[k] = next; i++; }
  } else pos.push(a);
}
const [configArg, version, command, ref] = pos as [string, string, string, string | undefined];
if (!configArg || !version || !command) die(USAGE);
const CONFIG = resolve(configArg);
if (!existsSync(CONFIG)) die(`No config file at ${CONFIG}`);
const cfg = readConfig(CONFIG);
const bad = badVersion(version);
if (bad) die(bad);
if (!cfg.sources.some(s => s.version === version)) die(`The config has no version "${version}". Versions: ${cfg.sources.map(s => s.version).join(", ")}`);
const PORT = Number(flags.port ?? 4680);
const AUTHOR = String(flags.author ?? process.env.VIDEO_REVIEW_AUTHOR ?? "agent");
const str = (k: string) => (typeof flags[k] === "string" ? (flags[k] as string) : undefined);

function frameOf(t: string | undefined, name: string): number | undefined {
  if (t === undefined) return undefined;
  let f: number;
  if (/^f\d+$/.test(t)) f = Number(t.slice(1));
  else {
    const m = /^(?:(\d+):)?(\d+(?:\.\d+)?)$/.exec(t);
    if (!m) die(`--${name} "${t}" is not a time. Use 1:23.50, 83.5 or f2004.`);
    f = Math.floor((Number(m[1] ?? 0) * 60 + Number(m[2])) * cfg.fps + 1e-4);
  }
  return f;
}
async function text(): Promise<string> {
  const t = str("text");
  if (t === undefined) die(`${command} needs --text.`);
  return t === "-" ? (await Bun.stdin.text()).trim() : t;
}
const needRef = () => ref ?? die(`${command} needs a comment: an id (c7k2p) or a number (#3).`);

// ---- the server, when it runs for this config ----
type Server = { url: string } | null;
async function findServer(): Promise<Server> {
  const url = `http://127.0.0.1:${PORT}/api/feedback?version=${encodeURIComponent(version)}`;
  let r: Response;
  try {
    r = await fetch(url, { signal: AbortSignal.timeout(3000) });
  } catch {
    return null;   // no server on this port: write the file
  }
  if (decodeURIComponent(r.headers.get("x-review-config") ?? "") !== CONFIG) {
    const j = (await r.json().catch(() => ({}))) as { tool?: string; file?: string };
    // A server from before API 2 sends no X-Review-Config. When it writes this file, the page would overwrite our change.
    if (j.tool === "video-review" && j.file === feedbackPath(cfg, version)) {
      die(`The review server on port ${PORT} is an old version. Restart it (bun serve.ts ${configArg}) and reload the page, then try again.`);
    }
    return null;   // a server for another config: this file is not open in a page there
  }
  return { url: `http://127.0.0.1:${PORT}` };
}

async function viaServer(server: NonNullable<Server>, op: Op) {
  const r = await fetch(`${server.url}/api/feedback/change?version=${encodeURIComponent(version)}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(op),
  });
  const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (!r.ok) die(String(j.error ?? `HTTP ${r.status}`));
  return j;
}

async function viaFile(op: Op) {
  const file = feedbackPath(cfg, version);
  try {
    const data = readFeedback(file) ?? emptyFeedback(cfg, version);
    const rev = revOf(data);
    const result = applyOp(data, op, v => readFeedback(feedbackPath(cfg, v)));
    finish(data).rev = rev + 1;
    await writeAtomic(file, toText(data));
    return { file, ...result, rev: data.rev };
  } catch (e) {
    die(e instanceof OpError || e instanceof Error ? e.message : String(e));
  }
}

async function readNow(server: Server): Promise<Feedback | null> {
  if (!server) return readFeedback(feedbackPath(cfg, version));
  const r = await fetch(`${server.url}/api/feedback?version=${encodeURIComponent(version)}`);
  const j = (await r.json()) as { data?: Feedback; error?: string };
  if (!r.ok) die(j.error ?? `HTTP ${r.status}`);
  return j.data ?? null;
}

function show(c: Comment): string {
  const span = c.inFrame === c.outFrame ? `${c.in ?? ""} f${c.inFrame}` : `${c.in ?? ""} to ${c.out ?? ""} f${c.inFrame}-${c.outFrame}`;
  const state = c.resolved ? `resolved by ${c.resolved.by}` : "open";
  const marks = c.strokes?.length ? `, ${c.strokes.length} marks` : "";
  const from = c.from ? `, from ${c.from.version} ${c.from.id}` : "";
  const lines = [`#${c.n} ${idOf(c)}  ${span}  [${c.author ?? "no author"}, ${state}${marks}${from}]`];
  lines.push("    " + (c.text || "(drawing only)").replace(/\n/g, "\n    "));
  for (const r of c.replies ?? []) lines.push(`    > ${r.author} (${r.at.slice(0, 16).replace("T", " ")} UTC): ${r.text.replace(/\n/g, "\n      ")}`);
  return lines.join("\n");
}

// ---- run ----
const server = await findServer();
let op: Op | null = null;
switch (command) {
  case "list": {
    const data = await readNow(server);
    if (!data) { console.log(flags.json ? "[]" : `No file feedback-${version}.json yet.`); break; }
    const list = data.comments.map((c, i) => ({ ...c, n: c.n ?? i + 1, id: idOf({ ...c, n: c.n ?? i + 1 }) }));
    const shown = flags.open ? list.filter(c => !c.resolved) : list;
    if (flags.json) console.log(JSON.stringify(shown, null, 1));
    else {
      console.log(`${version}: ${list.length} comments, ${list.filter(c => !c.resolved).length} open, rev ${revOf(data)}${server ? " (through the server)" : ""}`);
      for (const c of shown) console.log("\n" + show(c));
    }
    break;
  }
  case "add": {
    const inFrame = frameOf(str("in"), "in") ?? die("add needs --in.");
    op = { op: "add", author: AUTHOR, text: await text(), inFrame, outFrame: frameOf(str("out"), "out") };
    break;
  }
  case "reply": op = { op: "reply", ref: needRef(), author: AUTHOR, text: await text() }; break;
  case "resolve": op = { op: "resolve", ref: needRef(), author: AUTHOR }; break;
  case "reopen": op = { op: "reopen", ref: needRef() }; break;
  case "move": {
    const inFrame = frameOf(str("in"), "in") ?? die("move needs --in.");
    op = { op: "move", ref: needRef(), inFrame, outFrame: frameOf(str("out"), "out") };
    break;
  }
  case "carry": op = { op: "carry", from: str("from") ?? die("carry needs --from <version>."), author: AUTHOR }; break;
  default: die(`Unknown command "${command}".\n\n${USAGE}`);
}
if (op) {
  const result = server ? await viaServer(server, op) : await viaFile(op);
  const { tool: _t, api: _a, ...rest } = result as Record<string, unknown>;
  console.log(JSON.stringify({ ...rest, via: server ? `server :${PORT}` : "file" }));
}
