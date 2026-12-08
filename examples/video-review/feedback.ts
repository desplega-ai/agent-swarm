// Shared by serve.ts and comment.ts: read the config, read and write feedback-<version>.json, and apply the
// changes that agents send (add, reply, resolve, reopen, move, carry). The page does not use this file: it
// keeps its own copy of the format in index.html. See README.md, "Export format".
import { existsSync, readFileSync } from "node:fs";
import { rename, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

export type Stroke = { tool: string; color: string; width: number; frame: number; points: number[][] };
export type Reply = { id: string; author: string; at: string; text: string };
export type Comment = {
  n?: number; id?: string; author?: string; in?: string; out?: string; inFrame: number; outFrame: number;
  startSec?: number; endSec?: number; text: string; strokes: Stroke[];
  replies?: Reply[]; resolved?: { by: string; at: string } | null; from?: { version: string; id: string };
};
export type Feedback = {
  tool: string; project: string; version: string; video: string; src: string; fps: number; frames?: number;
  exportedAt: string; rev?: number; comments: Comment[];
};
export type Config = { file: string; dir: string; project: string; fps: number; sources: { version: string; src: string }[] };

/** The config is a browser script that sets window.REVIEW. Run it here to learn its versions and its videos.
 *  Read it on each use, so a new cut in the config needs no restart. */
export function readConfig(file: string): Config {
  const win: { REVIEW?: { project?: unknown; fps?: unknown; sources?: { version?: unknown; src?: unknown }[] } } = {};
  new Function("window", readFileSync(file, "utf8"))(win);
  const dir = dirname(file);
  const sources = Array.isArray(win.REVIEW?.sources) ? win.REVIEW.sources : [];
  return {
    file, dir,
    project: String(win.REVIEW?.project ?? "video"),
    fps: Number(win.REVIEW?.fps) || 24,
    sources: sources.map(s => ({ version: String(s.version), src: resolve(dir, String(s.src)) })),
  };
}

/** A version name that is safe in a file name. Returns the error text, or null when the name is good. */
export function badVersion(version: string | null | undefined): string | null {
  if (!version || version.length > 120 || /[/\\\x00-\x1f]/.test(version) || version.includes("..")) return "This version name cannot be a file name.";
  return null;
}
export const feedbackPath = (cfg: Config, version: string) => join(cfg.dir, `feedback-${version}.json`);

/** The file of a version. null: no file. Throws when the file is not a review export. */
export function readFeedback(file: string): Feedback | null {
  if (!existsSync(file)) return null;
  let data: Feedback;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error(`${basename(file)} is not JSON. Repair it or move it.`);
  }
  if (!data || !Array.isArray(data.comments)) throw new Error(`${basename(file)} is not a review export. Repair it or move it.`);
  return data;
}
export const revOf = (data: Feedback | null) => (data && Number.isInteger(data.rev) ? (data.rev as number) : 0);

/** Write to a temp file, then rename, so a reader never sees half a file. */
export async function writeAtomic(file: string, text: string): Promise<void> {
  const tmp = join(dirname(file), `.${basename(file)}.${process.pid}.tmp`);
  try {
    await Bun.write(tmp, text);
    await rename(tmp, file);
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }
}
export const toText = (data: Feedback) => JSON.stringify(data, null, 1);

export function newId(prefix: "c" | "r"): string {
  return prefix + Date.now().toString(36).slice(-4) + Math.random().toString(36).slice(2, 6);
}
/** A comment from a file without ids gets "n<number>". The page uses the same rule, so both find the same comment. */
export const idOf = (c: Comment) => c.id || "n" + c.n;

function tc(f: number, fps: number): string {
  const s = f / fps, m = Math.floor(s / 60);
  return m + ":" + (s - m * 60).toFixed(2).padStart(5, "0");
}

/** Sort, number and fill the derived fields, like the export of the page. */
export function finish(data: Feedback): Feedback {
  const fps = data.fps;
  for (const c of data.comments) c.id = idOf(c);
  data.comments.sort((a, b) => a.inFrame - b.inFrame || a.outFrame - b.outFrame || String(a.id).localeCompare(String(b.id)));
  data.comments = data.comments.map((c, i) => {
    const out: Comment = {
      n: i + 1, id: c.id, ...(c.author ? { author: c.author } : {}),
      in: tc(c.inFrame, fps), out: tc(c.outFrame, fps), inFrame: c.inFrame, outFrame: c.outFrame,
      startSec: +(c.inFrame / fps).toFixed(3), endSec: +((c.outFrame + 1) / fps).toFixed(3), text: c.text, strokes: c.strokes || [],
    };
    if (c.replies?.length) out.replies = c.replies;
    if (c.resolved) out.resolved = c.resolved;
    if (c.from) out.from = c.from;
    return out;
  });
  data.exportedAt = new Date().toISOString();
  return data;
}

/** A new, empty export of a version, with the header that the page writes. */
export function emptyFeedback(cfg: Config, version: string): Feedback {
  const src = cfg.sources.find(s => s.version === version)?.src ?? "";
  return { tool: "video-review", project: cfg.project, version, video: basename(src), src, fps: cfg.fps, exportedAt: "", comments: [] };
}

export type Op =
  | { op: "add"; author: string; text: string; inFrame: number; outFrame?: number }
  | { op: "reply"; ref: string; author: string; text: string }
  | { op: "resolve"; ref: string; author: string }
  | { op: "reopen"; ref: string }
  | { op: "move"; ref: string; inFrame: number; outFrame?: number }
  | { op: "carry"; from: string; author?: string };

/** A comment by id ("c7k2p") or by number ("#3"). */
function find(data: Feedback, ref: string): Comment {
  const c = /^#\d+$/.test(ref) ? data.comments.find(x => x.n === Number(ref.slice(1))) : data.comments.find(x => idOf(x) === ref);
  if (!c) throw new OpError(404, `No comment ${ref} in version ${data.version}.`);
  return c;
}
export class OpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
const frame = (v: unknown, name: string) => {
  if (!Number.isInteger(v) || (v as number) < 0) throw new OpError(400, `${name} must be a frame number (0 or more).`);
  return v as number;
};
const words = (v: unknown, name: string) => {
  if (typeof v !== "string" || !v.trim()) throw new OpError(400, `${name} is empty.`);
  return v;
};

/** Apply one change to the export (in place). `other` reads the export of another version (for carry).
 *  Returns what the caller prints: the id of the comment, and for carry the number of comments. */
export function applyOp(data: Feedback, op: Op, other: (version: string) => Feedback | null): { id?: string; carried?: number; skipped?: number } {
  for (const c of data.comments) c.id = idOf(c);
  const now = new Date().toISOString();
  switch (op?.op) {
    case "add": {
      const a = frame(op.inFrame, "in"), b = op.outFrame == null ? a : frame(op.outFrame, "out");
      const c: Comment = { id: newId("c"), author: words(op.author, "author"), inFrame: Math.min(a, b), outFrame: Math.max(a, b), text: words(op.text, "text"), strokes: [] };
      data.comments.push(c);
      return { id: c.id };
    }
    case "reply": {
      const c = find(data, op.ref);
      (c.replies ||= []).push({ id: newId("r"), author: words(op.author, "author"), at: now, text: words(op.text, "text") });
      return { id: c.id };
    }
    case "resolve": {
      const c = find(data, op.ref);
      if (!c.resolved) c.resolved = { by: words(op.author, "author"), at: now };
      return { id: c.id };
    }
    case "reopen": {
      const c = find(data, op.ref);
      delete c.resolved;
      return { id: c.id };
    }
    case "move": {
      const c = find(data, op.ref);
      const a = frame(op.inFrame, "in"), b = op.outFrame == null ? a + (c.outFrame - c.inFrame) : frame(op.outFrame, "out");
      const d = Math.min(a, b) - c.inFrame;
      c.inFrame = Math.min(a, b); c.outFrame = Math.max(a, b);
      for (const s of c.strokes || []) s.frame = Math.min(c.outFrame, Math.max(c.inFrame, s.frame + d));   // marks move with their range
      return { id: c.id };
    }
    case "carry": {
      const bad = badVersion(op.from);
      if (bad) throw new OpError(400, bad);
      if (op.from === data.version) throw new OpError(400, "A version cannot carry its own comments.");
      const src = other(op.from);
      if (!src) throw new OpError(404, `No file feedback-${op.from}.json next to the config.`);
      // Carried before: the same id (a chain v7, v8, v9 keeps the id) or a `from` link to this comment.
      const have = new Set(data.comments.flatMap(c => [c.id, c.from && `${c.from.version}/${c.from.id}`]));
      let carried = 0, skipped = 0;
      for (const c of src.comments) {
        if (c.resolved) continue;
        const srcId = idOf(c);
        if ((c.id && have.has(c.id)) || have.has(`${op.from}/${srcId}`)) { skipped++; continue; }
        // A comment from a file without ids ("n3") gets a new id: "n3" can be another comment in this file.
        data.comments.push({ ...structuredClone(c), id: c.id || newId("c"), from: { version: op.from, id: srcId } });
        carried++;
      }
      return { carried, skipped };
    }
    default:
      throw new OpError(400, "Unknown change. Use add, reply, resolve, reopen, move or carry.");
  }
}
