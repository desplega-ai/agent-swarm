import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  closeDb,
  completeTask,
  createAgent,
  createTaskExtended,
  getDbClient,
  getTaskAttachments,
  initDb,
  insertTaskAttachment,
  startTask,
  updateTaskVcs,
} from "../be/db";
import { taskShippingEvidenceSql } from "../be/db-queries/task-artifacts";
import { extractGitHubPullRequestUrls } from "../utils/github-pull-request";

const TEST_DB_PATH = "./test-task-artifacts.sqlite";
let agentId: string;

beforeAll(async () => {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await Bun.file(`${TEST_DB_PATH}${suffix}`).delete();
    } catch {}
  }
  initDb(TEST_DB_PATH);
  agentId = (await createAgent({ name: "Task artifact test agent", isLead: false, status: "idle" }))
    .id;
});

afterAll(async () => {
  closeDb();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await Bun.file(`${TEST_DB_PATH}${suffix}`).delete();
    } catch {}
  }
});

async function inProgressTask(name: string) {
  const task = await createTaskExtended(name, { agentId, source: "api" });
  await startTask(task.id);
  return task;
}

describe("GitHub pull-request extraction", () => {
  test("canonicalizes, deduplicates, and strips URL suffixes", () => {
    expect(
      extractGitHubPullRequestUrls(
        "See https://github.com/Owner/repo.name/pull/42/files and " +
          "https://github.com/Owner/repo.name/pull/42#discussion plus " +
          "github.com/other/repo/pull/7).",
      ),
    ).toEqual([
      {
        url: "https://github.com/Owner/repo.name/pull/42",
        owner: "Owner",
        repo: "repo.name",
        number: 42,
      },
      {
        url: "https://github.com/other/repo/pull/7",
        owner: "other",
        repo: "repo",
        number: 7,
      },
    ]);
    expect(extractGitHubPullRequestUrls("https://notgithub.com/o/r/pull/8")).toEqual([]);
  });
});

describe("automatic task pull-request attachments", () => {
  test("records every PR from successful task completion", async () => {
    const task = await inProgressTask("completion records PRs");
    await completeTask(
      task.id,
      "Shipped https://github.com/desplega-ai/agent-swarm/pull/1200 and " +
        "https://github.com/desplega-ai/docs/pull/81).",
    );

    expect(
      (await getTaskAttachments(task.id)).map((attachment) => ({
        name: attachment.name,
        url: attachment.url,
        intent: attachment.intent,
        providerId: attachment.providerId,
        providerKey: attachment.providerKey,
      })),
    ).toEqual([
      {
        name: "GitHub pull request #1200",
        url: "https://github.com/desplega-ai/agent-swarm/pull/1200",
        intent: "task-deliverable",
        providerId: "github",
        providerKey: "https://github.com/desplega-ai/agent-swarm/pull/1200",
      },
      {
        name: "GitHub pull request #81",
        url: "https://github.com/desplega-ai/docs/pull/81",
        intent: "task-deliverable",
        providerId: "github",
        providerKey: "https://github.com/desplega-ai/docs/pull/81",
      },
    ]);
  });

  test("reconciles generated VCS attachments while preserving caller-authored rows", async () => {
    const task = await createTaskExtended("VCS discovery replaces generated PR", {
      agentId,
      source: "api",
    });
    const callerUrl = "https://github.com/caller/owned/pull/77";
    await insertTaskAttachment({
      taskId: task.id,
      agentId,
      name: "Caller-owned evidence",
      kind: "url",
      url: callerUrl,
      providerId: "github",
      intent: "task-deliverable",
      description: "Pull request shipped by this task",
    });

    await updateTaskVcs(task.id, {
      vcsProvider: "github",
      vcsRepo: "owner/repo",
      vcsNumber: 1,
      vcsUrl: "https://github.com/owner/repo/pull/1",
    });
    await updateTaskVcs(task.id, {
      vcsProvider: "github",
      vcsRepo: "owner/repo",
      vcsNumber: 2,
      vcsUrl: "https://github.com/owner/repo/pull/2",
    });

    expect(
      (await getTaskAttachments(task.id)).map(({ name, url, providerId }) => ({
        name,
        url,
        providerId,
      })),
    ).toEqual([
      { name: "Caller-owned evidence", url: callerUrl, providerId: "github" },
      {
        name: "GitHub pull request #2",
        url: "https://github.com/owner/repo/pull/2",
        providerId: "github",
      },
    ]);

    await updateTaskVcs(task.id, {
      vcsProvider: "gitlab",
      vcsRepo: "owner/repo",
      vcsNumber: 3,
      vcsUrl: "https://gitlab.com/owner/repo/-/merge_requests/3",
    });
    expect((await getTaskAttachments(task.id)).map(({ name, url }) => ({ name, url }))).toEqual([
      { name: "Caller-owned evidence", url: callerUrl },
    ]);
  });
});

describe("GitHub Enterprise host (GITHUB_URL)", () => {
  const saved = process.env.GITHUB_URL;
  afterAll(() => {
    if (saved === undefined) delete process.env.GITHUB_URL;
    else process.env.GITHUB_URL = saved;
  });

  async function hasPullRequest(output: string): Promise<number | undefined> {
    const task = await createTaskExtended(`ghes: ${output}`, { agentId, source: "api" });
    await getDbClient().run("UPDATE agent_tasks SET output = ? WHERE id = ?", [output, task.id]);
    const sql = taskShippingEvidenceSql("t");
    const row = await getDbClient().get<{ hasPullRequest: number }>(
      `SELECT ${sql.hasPullRequest} AS hasPullRequest FROM agent_tasks t WHERE t.id = ?`,
      [task.id],
    );
    return row?.hasPullRequest;
  }

  test("invalid GITHUB_URL: completeTask still completes and records github.com PRs", async () => {
    process.env.GITHUB_URL = "https://ghe.test/path";
    const task = await inProgressTask("invalid GITHUB_URL completion");
    const done = await completeTask(
      task.id,
      "Done: https://github.com/o/r/pull/9 (not https://ghe.test/o/r/pull/9)",
    );
    expect(done?.status).toBe("completed");
    expect((await getTaskAttachments(task.id)).map((attachment) => attachment.url)).toEqual([
      "https://github.com/o/r/pull/9",
    ]);
    expect(await hasPullRequest("Opened https://github.com/o/r/pull/9")).toBe(1);
  });
});
