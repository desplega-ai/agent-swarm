import { afterAll, beforeAll, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  closeDb,
  createAgent,
  createTaskExtended,
  createWorkflow,
  createWorkflowRun,
  getDbClient,
  initDb,
} from "../be/db";
import { findActiveTasksByVcs } from "../be/db/tasks/read";
import { handlePullRequest } from "../github/handlers";
import { GITHUB_BOT_NAME } from "../github/mentions";

const DB = "./test-github-review-request-wait.sqlite";
const REPO = "acme/widgets";
const SHA = "a".repeat(40);
let workflowId = "";

beforeAll(async () => {
  initDb(DB);
  await createAgent({ id: crypto.randomUUID(), name: "Lead", status: "idle", isLead: true });
  const workflow = await createWorkflow({
    name: "pr-review",
    definition: { nodes: [{ id: "hold", type: "wait", config: { mode: "time", durationMs: 1 } }] },
  });
  workflowId = workflow.id;
});

afterAll(async () => {
  closeDb();
  for (const suffix of ["", "-wal", "-shm"]) await unlink(DB + suffix).catch(() => {});
});

async function startReviewRun(pr: number): Promise<string> {
  const id = crypto.randomUUID();
  const triggerData = { repo: REPO, pr, sha: SHA, sideEffects: true };
  await createWorkflowRun({ id, workflowId, triggerData });
  return id;
}

/**
 * Sends the request with the real interval and bound on a fake clock, and runs `duringWait`
 * in the first pause between two run lookups.
 */
async function requestReview(number: number, duringWait?: () => Promise<unknown>) {
  let waitedMs = 0;
  const result = await handlePullRequest(
    {
      action: "review_requested",
      pull_request: {
        number,
        title: "Add a widget",
        body: null,
        html_url: `https://github.com/${REPO}/pull/${number}`,
        user: { login: "dev" },
        head: { ref: "feature", sha: SHA },
        base: { ref: "main" },
        merged: false,
      },
      repository: { full_name: REPO, html_url: `https://github.com/${REPO}` },
      sender: { login: "dev" },
      requested_reviewer: { login: GITHUB_BOT_NAME, id: 1 },
    },
    {
      now: () => waitedMs,
      sleep: async (ms) => {
        if (waitedMs === 0) await duringWait?.();
        waitedMs += ms;
      },
    },
  );
  const tasks = await findActiveTasksByVcs(REPO, number, "github");
  return { created: result.created, tasks: tasks.length, waitedMs };
}

test("a run that covers the head at the first check opens no task and does not wait", async () => {
  await startReviewRun(1);
  expect(await requestReview(1)).toEqual({ created: false, tasks: 0, waitedMs: 0 });
});

test("a run that appears on a later check opens no task", async () => {
  const result = await requestReview(2, () => startReviewRun(2));
  expect(result).toEqual({ created: false, tasks: 0, waitedMs: 500 });
});

test("no run by the bound opens one task", async () => {
  expect(await requestReview(3)).toEqual({ created: true, tasks: 1, waitedMs: 7_000 });
});

test("a task that another event opens during the wait is the only one", async () => {
  const result = await requestReview(4, () =>
    createTaskExtended("Mentioned on the PR", {
      source: "github",
      vcsProvider: "github",
      vcsRepo: REPO,
      vcsNumber: 4,
    }),
  );
  expect(result).toEqual({ created: false, tasks: 1, waitedMs: 7_000 });
});

test("a lookup that throws opens one task", async () => {
  const runId = await startReviewRun(5);
  await getDbClient().run(`UPDATE workflow_runs SET "triggerData" = ? WHERE id = ?`, ["{", runId]);
  expect(await requestReview(5)).toEqual({ created: true, tasks: 1, waitedMs: 0 });
});
