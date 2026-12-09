import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { closeDb, initDb } from "../be/db";
import { getTemplateDefinition } from "../prompts/registry";
import { resolveTemplate } from "../prompts/resolver";
// Side-effect import: registers all GitHub templates
import "../github/templates";

async function ensureTemplatesRegistered(): Promise<void> {
  if (getTemplateDefinition("github.pull_request.assigned")) return;
  const ts = Date.now();
  await import(`../github/templates?t=${ts}`);
}

const TEST_DB_PATH = "./test-prompt-github.sqlite";

beforeAll(async () => {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(TEST_DB_PATH + suffix);
    } catch {
      // File doesn't exist
    }
  }
  initDb(TEST_DB_PATH);
});

beforeEach(async () => {
  await ensureTemplatesRegistered();
});

afterAll(async () => {
  closeDb();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(TEST_DB_PATH + suffix);
    } catch {
      // File doesn't exist
    }
  }
});

// ============================================================================
// Backward compatibility: byte-identical output
// ============================================================================

describe("backward compatibility — byte-identical output", () => {
  // -- PR assigned --
  test("github.pull_request.assigned produces expected output", async () => {
    const result = await resolveTemplate("github.pull_request.assigned", {
      pr_number: 42,
      pr_title: "Fix bug",
      bot_name: "agent-swarm-bot",
      sender_login: "alice",
      repo_full_name: "owner/repo",
      head_ref: "feature",
      base_ref: "main",
      pr_url: "https://github.com/owner/repo/pull/42",
      context: "Some PR body text",
    });

    expect(result.skipped).toBe(false);
    expect(result.unresolved.length).toBe(0);

    const expected = `[GitHub PR #42] Fix bug

Assigned to: @agent-swarm-bot
From: alice
Repo: owner/repo
Branch: feature \u2192 main
URL: https://github.com/owner/repo/pull/42

Context:
Some PR body text

---
As lead, delegate work that needs a checkout, code changes or a review to a worker. Handle a status-only event yourself.
\ud83d\udca1 Suggested: /review-pr or /respond-github`;

    expect(result.text).toBe(expected);
  });

  // -- Comment mentioned (PR, with existing task) --
  test("github.comment.mentioned (PR, with related task) produces expected output", async () => {
    const result = await resolveTemplate("github.comment.mentioned", {
      target_type: "PR",
      target_number: 42,
      target_title: "Fix bug",
      sender_login: "alice",
      repo_full_name: "owner/repo",
      comment_url: "https://github.com/owner/repo/pull/42#issuecomment-123",
      context: "Can you fix this?",
      related_task_section:
        "Related task: task-123\n\ud83d\udd00 Consider routing to the same agent working on the related task.\n",
      command_suggestions: "\ud83d\udca1 Suggested: /respond-github or /review-pr",
    });

    expect(result.skipped).toBe(false);

    const expected = `[GitHub PR #42 Comment] Fix bug

From: alice
Repo: owner/repo
URL: https://github.com/owner/repo/pull/42#issuecomment-123

Comment:
Can you fix this?

---
Related task: task-123
\ud83d\udd00 Consider routing to the same agent working on the related task.
As lead, delegate work that needs a checkout, code changes or a review to a worker. Handle a status-only event yourself.
\ud83d\udca1 Suggested: /respond-github or /review-pr`;

    expect(result.text).toBe(expected);
  });
});
