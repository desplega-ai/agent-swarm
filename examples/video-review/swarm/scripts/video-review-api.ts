import type { ScriptContext } from "swarm-sdk";

// Video Review backend (app script action `api`). install.sh fills the __X__ values below.
// Needs swarm config secret AGENT_FS_API_KEY: an agent-fs API key with read/write on DRIVE.
//
// Ops: list, open, read, save (the reviewer page), comment (one change from an agent or a script).
// The feedback file has a `rev` number. Each write adds 1. `save` sends the rev that the page read last:
// when the file changed since then, the answer is { conflict, feedback, rev } and the page merges.

const ORG = "__FS_ORG__";        // agent-fs org id of the drive your swarm mounts
const DRIVE = "__FS_DRIVE__";    // agent-fs drive id (the swarm's default drive, also mounted at /afs)
const FS_API = "__FS_API__";     // agent-fs API base URL
const LIVE = "__FS_LIVE__";      // agent-fs web UI base URL, used for feedback-file links
const DASH = "__DASH__";         // your swarm dashboard base URL
const EXTS = ["mp4", "webm", "mov", "m4v"];

/** `/a/./b//c.mp4` -> `/a/b/c.mp4`; rejects `..` and relative paths. */
function cleanPath(p: unknown): string {
  if (typeof p !== "string" || !p.startsWith("/")) throw new Error("path must be an absolute agent-fs path");
  const parts = p.split("/").filter((s) => s && s !== ".");
  if (parts.some((s) => s === "..")) throw new Error("path must not contain ..");
  return "/" + parts.join("/");
}

/** Feedback file convention: `<video-dir>/.review/<video-stem>.feedback.json`. */
function feedbackPathFor(video: string): string {
  const i = video.lastIndexOf("/");
  const dir = video.slice(0, i) || "";
  const name = video.slice(i + 1);
  const stem = name.includes(".") ? name.slice(0, name.lastIndexOf(".")) : name;
  return `${dir}/.review/${stem}.feedback.json`;
}

const liveUrl = (p: string) => `${LIVE}/file/~/${ORG}/${DRIVE}${p.split("/").map(encodeURIComponent).join("/")}`;

const revOf = (doc: any) => (doc && Number.isInteger(doc.rev) ? (doc.rev as number) : 0);
const newId = (prefix: "c" | "r") => prefix + Date.now().toString(36).slice(-4) + Math.random().toString(36).slice(2, 6);
const idOf = (c: any, i: number) => String(c.id ?? `n${c.n ?? i + 1}`);

function timecode(f: number, fps: number): string {
  const s = f / fps, m = Math.floor(s / 60);
  return m + ":" + (s - m * 60).toFixed(2).padStart(5, "0");
}

/** Sort, number and fill the derived fields of each comment, like a save of the page. */
function finish(doc: any): void {
  const fps = Number(doc.fps) || 30;
  doc.fps = fps;
  const list: any[] = doc.comments.map((c: any, i: number) => ({ ...c, id: idOf(c, i) }));
  list.sort((a, b) => a.inFrame - b.inFrame || a.outFrame - b.outFrame || a.id.localeCompare(b.id));
  doc.comments = list.map((c, i) => ({
    ...c, n: i + 1, in: timecode(c.inFrame, fps), out: timecode(c.outFrame, fps),
    startSec: +(c.inFrame / fps).toFixed(3), endSec: +((c.outFrame + 1) / fps).toFixed(3),
  }));
}

/** A frame number from `<name>Frame` (a frame) or `<name>Sec` (seconds). undefined when the change has neither. */
function frameArg(change: any, name: "in" | "out", fps: number): number | undefined {
  const f = change[`${name}Frame`], s = change[`${name}Sec`];
  if (f == null && s == null) return undefined;
  const v = f != null ? f : Math.floor(Number(s) * fps + 1e-4);
  if (!Number.isInteger(v) || v < 0) throw new Error(`${name}Frame must be a frame number (0 or more), or give ${name}Sec in seconds`);
  return v;
}
function words(v: unknown, name: string): string {
  if (typeof v !== "string" || !v.trim()) throw new Error(`${name} is empty`);
  return v;
}

/**
 * Apply one change to the feedback doc, in place. `author` is the caller. `other` reads the feedback of another video (carry).
 * Changes: add { inFrame | inSec, outFrame? | outSec?, text }, reply { ref, text }, resolve { ref }, reopen { ref },
 * move { ref, inFrame | inSec, outFrame? | outSec? }, carry { from: <path of the cut before> }.
 * `ref` is a comment id, or "#<number>" for its place in the list.
 */
async function applyChange(doc: any, change: any, author: string, other: (video: string) => Promise<any>): Promise<Record<string, unknown>> {
  const fps = Number(doc.fps) || 30;
  const now = new Date().toISOString();
  doc.comments = doc.comments.map((c: any, i: number) => ({ ...c, id: idOf(c, i), n: c.n ?? i + 1 }));
  const find = (ref: unknown) => {
    const r = String(ref ?? "");
    const c = /^#\d+$/.test(r) ? doc.comments.find((x: any) => x.n === Number(r.slice(1))) : doc.comments.find((x: any) => x.id === r);
    if (!c) throw new Error(`no comment ${r} on ${doc.video}`);
    return c;
  };
  switch (change?.op) {
    case "add": {
      const a = frameArg(change, "in", fps);
      if (a === undefined) throw new Error("add needs inFrame or inSec");
      const b = frameArg(change, "out", fps) ?? a;
      const c = { id: newId("c"), author, inFrame: Math.min(a, b), outFrame: Math.max(a, b), text: words(change.text, "text"), strokes: [], createdAt: now };
      doc.comments.push(c);
      return { id: c.id };
    }
    case "reply": {
      const c = find(change.ref);
      (c.replies ||= []).push({ id: newId("r"), author, at: now, text: words(change.text, "text") });
      return { id: c.id };
    }
    case "resolve": {
      const c = find(change.ref);
      if (!c.resolved) c.resolved = { by: author, at: now };
      return { id: c.id };
    }
    case "reopen": {
      const c = find(change.ref);
      delete c.resolved;
      return { id: c.id };
    }
    case "move": {
      const c = find(change.ref);
      const a = frameArg(change, "in", fps);
      if (a === undefined) throw new Error("move needs inFrame or inSec");
      const b = frameArg(change, "out", fps) ?? a + (c.outFrame - c.inFrame);   // without an out point the length stays
      const d = Math.min(a, b) - c.inFrame;
      c.inFrame = Math.min(a, b); c.outFrame = Math.max(a, b);
      for (const s of c.strokes ?? []) s.frame = Math.min(c.outFrame, Math.max(c.inFrame, s.frame + d));   // marks move with their range
      return { id: c.id };
    }
    case "carry": {
      const from = cleanPath(change.from);
      if (from === doc.video) throw new Error("a video cannot carry its own comments");
      const src = await other(from);
      if (!src) throw new Error(`no feedback file for ${from}`);
      if (!doc.comments.length && src.fps) doc.fps = src.fps;
      // Carried before: the same id (a chain of cuts keeps the id) or a `from` link to this comment.
      const have = new Set(doc.comments.flatMap((c: any) => [c.id, c.from && `${c.from.version}\n${c.from.id}`]));
      let carried = 0, skipped = 0;
      (src.comments as any[]).forEach((c, i) => {
        if (c.resolved) return;
        const id = idOf(c, i);
        if (have.has(id) || have.has(`${from}\n${id}`)) { skipped++; return; }
        // The copy is not sent yet in this cut: the reviewer sends it again when it is still open.
        const { sentIn: _sent, n: _n, ...rest } = c;
        doc.comments.push({ ...rest, id, from: { version: from, id } });
        carried++;
      });
      return { carried, skipped };
    }
    default:
      throw new Error("unknown change: use add, reply, resolve, reopen, move or carry");
  }
}

export default async function run(rawArgs: any, ctx: ScriptContext) {
  const a = rawArgs ?? {};
  const key: any = await ctx.swarm.config.get("AGENT_FS_API_KEY");
  const ops = async (body: Record<string, unknown>) => {
    const r = await ctx.stdlib.fetch(`${FS_API}/orgs/${ORG}/ops`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ctx.stdlib.Redacted.value(key)}`, "content-type": "application/json" },
      body: JSON.stringify({ driveId: DRIVE, ...body }),
    } as any);
    const j: any = await r.json().catch(() => null);
    if (!r.ok) throw new Error(`agent-fs ${body.op} ${r.status}: ${j?.message ?? ""}`);
    return j;
  };
  const appId: string | undefined = a.app?.id;
  const reviewBase = a.pageId ? `${DASH}/pages/${a.pageId}?path=` : null;
  const caller = a.caller ?? {};
  const who: string | null = caller.name ?? caller.id ?? caller.kind ?? null;   // the person on the page, or the agent that calls

  if (a.op === "list") {
    const globs = await Promise.all(EXTS.map((e) => ops({ op: "glob", pattern: `**/*.${e}` }).catch(() => ({ matches: [] }))));
    const seen = new Set<string>();
    const videos: any[] = [];
    for (const g of globs) {
      for (const m of g?.matches ?? []) {
        let path: string;
        try { path = cleanPath(m.path); } catch { continue; }
        if (path.includes("/.review/") || seen.has(path)) continue;
        seen.add(path);
        videos.push({ path, size: m.size ?? null, modifiedAt: m.modifiedAt ?? null });
      }
    }
    videos.sort((x, y) => String(y.modifiedAt).localeCompare(String(x.modifiedAt)));
    // Which videos already have a review: the app rows mirror every feedback file.
    const reviews: Record<string, any> = {};
    if (appId) {
      const res: any = await ctx.swarm.app_rows_list({ appId, model: "review", limit: 1000 } as any);
      for (const r of (res?.data ?? res)?.rows ?? []) reviews[r.path] = { comments: r.comments, open: r.open, rounds: r.rounds, updatedAt: r.updatedAt };
    }
    return { videos, reviews };
  }

  const path = cleanPath(a.path);
  const fbPath = feedbackPathFor(path);
  /** The feedback file of a video. null: no file, or a file that is not JSON. */
  const readFeedback = async (video: string): Promise<any> => {
    const file = "/afs" + feedbackPathFor(video);
    if (!(await ctx.fs.exists(file))) return null;
    try {
      const doc = JSON.parse(await ctx.fs.readFile(file));
      return doc && Array.isArray(doc.comments) ? doc : null;
    } catch { return null; }
  };
  /** Write the feedback file with rev + 1, and mirror a summary row into the app. */
  const write = async (doc: any, rev: number) => {
    const now = new Date().toISOString();
    const out = { ...doc, tool: "video-review", schema: 2, video: path, feedbackFile: fbPath, rev: rev + 1, updatedAt: now, updatedBy: who };
    const dir = fbPath.slice(0, fbPath.lastIndexOf("/"));
    if (!(await ctx.fs.exists("/afs" + dir))) await ctx.fs.mkdir("/afs" + dir);
    await ctx.fs.writeFile("/afs" + fbPath, JSON.stringify(out, null, 1));

    if (appId) {
      const iters: any[] = Array.isArray(out.iterations) ? out.iterations : [];
      const last = iters[iters.length - 1];
      const values = {
        path,
        name: path.split("/").pop(),
        folder: path.slice(0, path.lastIndexOf("/")) || "/",
        comments: out.comments.length,
        open: out.comments.filter((c: any) => c.sentIn == null && !c.resolved).length,
        rounds: iters.length,
        lastTaskUrl: last?.taskId ? `${DASH}/tasks/${last.taskId}` : null,
        sessionUrl: out.thread?.rootTaskId ? `${DASH}/sessions/${out.thread.rootTaskId}` : null,
        lastSentAt: last?.sentAt ?? null,
        reviewUrl: reviewBase ? reviewBase + encodeURIComponent(path) : null,
        feedbackUrl: liveUrl(fbPath),
        editedBy: out.updatedBy,
      };
      const res: any = await ctx.swarm.app_rows_list({ appId, model: "review", equals: { path }, limit: 1 } as any);
      const row = ((res?.data ?? res)?.rows ?? [])[0];
      if (row) await ctx.swarm.app_row_patch({ appId, model: "review", rowId: row.id, values } as any);
      else await ctx.swarm.app_row_create({ appId, model: "review", values } as any);
    }
    return { updatedAt: now, rev: rev + 1, feedbackPath: fbPath };
  };

  if (a.op === "open") {
    const [stat, signed] = await Promise.all([
      ops({ op: "stat", path }),
      ops({ op: "signed-url", path, expiresIn: 3600 }),
    ]);
    const feedback = await readFeedback(path);
    return {
      video: { path, name: path.split("/").pop(), size: stat.size, modifiedAt: stat.modifiedAt, etag: stat.etag, url: signed.url, expiresAt: signed.expiresAt, liveUrl: liveUrl(path) },
      feedback,
      rev: revOf(feedback),
      viewer: who,
      feedbackPath: fbPath,
      feedbackLiveUrl: liveUrl(fbPath),
    };
  }

  // The file only, with no new signed video URL: the page reads it to show the changes of agents.
  if (a.op === "read") {
    const feedback = await readFeedback(path);
    return { feedback, rev: revOf(feedback), viewer: who, feedbackPath: fbPath };
  }

  if (a.op === "save") {
    const doc = a.doc;
    if (!doc || typeof doc !== "object" || !Array.isArray(doc.comments)) throw new Error("doc.comments must be an array");
    // shortcut: a check on rev and then a write, not a CAS. Two saves in the same moment can still lose one change.
    const current = await readFeedback(path);
    const rev = revOf(current);
    if (!a.force && current) {
      // A page from before threads sends no baseRev: it gets the old check on updatedAt.
      const stale = a.baseRev != null ? Number(a.baseRev) !== rev : !!current.updatedAt && current.updatedAt !== a.baseUpdatedAt;
      if (stale) return { conflict: true, feedback: current, rev };
    }
    return write(doc, rev);
  }

  // One change from an agent (MCP tool app-action-run) or a script. The caller is the author.
  if (a.op === "comment") {
    const current = await readFeedback(path);
    const doc = current ?? { video: path, name: path.split("/").pop(), fps: Number(a.change?.fps) || 30, comments: [] };
    const result = await applyChange(doc, a.change, who ?? "agent", readFeedback);
    finish(doc);
    return { ...result, ...(await write(doc, revOf(current))) };
  }

  throw new Error(`unknown op: ${a.op}`);
}
