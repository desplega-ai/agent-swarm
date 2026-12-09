import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  claimContextBoundNote,
  contextBoundNoteThreshold,
  createContextBoundNote,
  recordContextState,
} from "../hooks/context-bound-note";
import { renderContextBoundNote } from "../prompts/context-bound-note";
import { normalizeClaudeMessage } from "../providers/claude-session-events";

let dir: string;
let n = 0;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "context-bound-note-"));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** A fresh task file path with `contextTokens` recorded next to it. */
function taskFileWith(contextTokens?: number): string {
  const taskFile = join(dir, `task-${++n}.json`);
  if (contextTokens !== undefined) recordContextState(taskFile, contextTokens);
  return taskFile;
}

describe("contextBoundNoteThreshold", () => {
  test("off when unset, blank, invalid or 0", () => {
    expect(contextBoundNoteThreshold({})).toBe(0);
    expect(contextBoundNoteThreshold({ CONTEXT_BOUND_NOTE_TOKENS: "" })).toBe(0);
    expect(contextBoundNoteThreshold({ CONTEXT_BOUND_NOTE_TOKENS: " " })).toBe(0);
    expect(contextBoundNoteThreshold({ CONTEXT_BOUND_NOTE_TOKENS: "-5" })).toBe(0);
    expect(contextBoundNoteThreshold({ CONTEXT_BOUND_NOTE_TOKENS: "lots" })).toBe(0);
    expect(contextBoundNoteThreshold({ CONTEXT_BOUND_NOTE_TOKENS: "1e5" })).toBe(0);
    expect(contextBoundNoteThreshold({ CONTEXT_BOUND_NOTE_TOKENS: "99999999999999999999" })).toBe(
      0,
    );
    expect(contextBoundNoteThreshold({ CONTEXT_BOUND_NOTE_TOKENS: "0" })).toBe(0);
  });
});

describe("claimContextBoundNote", () => {
  test("fires once at the threshold, not again on later calls", async () => {
    const taskFile = taskFileWith(200_000);
    expect(await claimContextBoundNote(taskFile, 200_000)).toEqual({ contextTokens: 200_000 });
    expect(await claimContextBoundNote(taskFile, 200_000)).toBeNull();
    recordContextState(taskFile, 400_000);
    expect(await claimContextBoundNote(taskFile, 200_000)).toBeNull();
  });

  test("concurrent hooks fire the note once", async () => {
    const taskFile = taskFileWith(300_000);
    const results = await Promise.all(
      Array.from({ length: 8 }, () => claimContextBoundNote(taskFile, 200_000)),
    );
    expect(results.filter((r) => r !== null)).toEqual([{ contextTokens: 300_000 }]);
  });
});

describe("createContextBoundNote", () => {
  function observer(
    threshold: number,
    inject: (note: string) => unknown = () => {},
    canDeliver: () => boolean = () => true,
    model?: () => string | undefined,
  ) {
    const notes: string[] = [];
    const observe = createContextBoundNote({
      threshold,
      canDeliver,
      model,
      inject: (note) => {
        notes.push(note);
        return inject(note);
      },
    });
    return { observe, notes };
  }

  test("no-op below the threshold, then fires once it is crossed", async () => {
    const { observe, notes } = observer(200_000);
    await observe(199_999);
    expect(notes).toEqual([]);
    await observe(210_000);
    expect(notes).toEqual([await renderContextBoundNote(210_000)]);
  });

  test("never rejects when injection fails, and does not retry", async () => {
    const { observe, notes } = observer(200_000, () => Promise.reject(new Error("closed")));
    await expect(observe(300_000)).resolves.toBeUndefined();
    await observe(300_000);
    expect(notes).toHaveLength(1);
  });

  test("holds a note rendered after its window closed, then delivers it on the next call", async () => {
    let open = false;
    const { observe, notes } = observer(200_000, undefined, () => open);
    await observe(300_000);
    expect(notes).toEqual([]);
    open = true;
    await observe(500_000);
    // The held note, not a re-render at the later size.
    expect(notes).toEqual([await renderContextBoundNote(300_000)]);
    await observe(600_000);
    expect(notes).toHaveLength(1);
  });
});

describe("normalizeClaudeMessage requestContextTokens", () => {
  const state = {
    taskId: "task-fixture",
    agentId: "agent-fixture",
    model: "claude-opus-5-5",
    contextWindowSize: 1_000_000,
    transport: "cli" as const,
  };
  const usage = {
    input_tokens: 10,
    cache_read_input_tokens: 180_000,
    cache_creation_input_tokens: 25_000,
    output_tokens: 4_000,
  };

  test("is input + cache read + cache write of a main-thread request", () => {
    const normalized = normalizeClaudeMessage(
      { type: "assistant", message: { content: [], usage } },
      state,
    );
    expect(normalized.requestContextTokens).toBe(205_010);
  });
});
