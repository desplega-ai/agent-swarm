// What a task records about the model and effort it ran on, and what a re-run
// of the same row carries over. Regression for: an agent's model/effort changed
// in the dashboard, and the next run of a task kept the previous values.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { closeDb, initDb } from "../be/db";
import { resumedTaskModelSelection, taskModelPin } from "../tasks/model-pin";

const TEST_DB_PATH = "./test-task-model-effort-rerun.sqlite";

async function removeDbFiles(path: string): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(path + suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

beforeAll(async () => {
  await removeDbFiles(TEST_DB_PATH);
  initDb(TEST_DB_PATH);
});

afterAll(async () => {
  closeDb();
  await removeDbFiles(TEST_DB_PATH);
});

describe("taskModelPin", () => {
  test("a model reported by a previous session is not a pin", () => {
    expect(taskModelPin({ model: "claude-opus-5-5", claudeSessionId: "s1" })).toBeUndefined();
  });

  test("a model a tier layer chose is not a pin", () => {
    expect(
      taskModelPin({
        model: "claude-opus-5-5",
        modelTier: "smart",
        resolvedModel: "claude-opus-5-5",
        modelSource: "tier-default",
      }),
    ).toBeUndefined();
  });

  test("the creator's model on an unclaimed row is the pin", () => {
    expect(taskModelPin({ model: "claude-sonnet-5-5" })).toBe("claude-sonnet-5-5");
  });

  test("a claimed pin keeps its alias", () => {
    expect(
      taskModelPin({
        model: "claude-opus-5-5",
        modelSource: "model",
        modelAlias: "latest:anthropic/opus",
        claudeSessionId: "s1",
      }),
    ).toBe("latest:anthropic/opus");
    expect(
      taskModelPin({
        model: "openai-codex/gpt-5.6-luna",
        resolvedModel: "gpt-5.6-luna",
        modelSource: "model",
      }),
    ).toBe("gpt-5.6-luna");
  });
});

describe("resumedTaskModelSelection", () => {
  test("a paused unpinned task resumes without the previous run's model or claim record", () => {
    expect(
      resumedTaskModelSelection({
        model: "claude-opus-5-5",
        resolvedModel: "claude-opus-5-5",
        modelSource: "tier-config",
        modelTier: "smart",
        claudeSessionId: "s1",
      }),
    ).toEqual({ model: undefined, resolvedModel: undefined, modelSource: undefined });
  });

  test("a paused pinned task resumes on its pin", () => {
    expect(
      resumedTaskModelSelection({
        model: "claude-sonnet-5-5",
        resolvedModel: "claude-sonnet-5-5",
        modelSource: "model",
        claudeSessionId: "s1",
      }),
    ).toEqual({
      model: "claude-sonnet-5-5",
      resolvedModel: "claude-sonnet-5-5",
      modelSource: "model",
    });
  });
});
