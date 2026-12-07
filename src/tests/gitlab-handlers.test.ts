import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  closeDb,
  createAgent,
  createTaskExtended,
  createUser,
  deleteKv,
  findTaskByVcs,
  getDbClient,
  getKv,
  getTaskById,
  initDb,
} from "../be/db";
import { findUserByExternalId, linkIdentity } from "../be/users";
import { getGitLabBotName } from "../gitlab/auth";
import { handleIssue, handleMergeRequest, handleNote, handlePipeline } from "../gitlab/handlers";
import type { IssueEvent, MergeRequestEvent, NoteEvent, PipelineEvent } from "../gitlab/types";
import { gitlabContextKey } from "../tasks/context-key";

const TEST_DB_PATH = "./test-gitlab-handlers.sqlite";

// ── Helpers ──

function makeMREvent(overrides: Partial<MergeRequestEvent> = {}): MergeRequestEvent {
  return {
    object_kind: "merge_request",
    event_type: "merge_request",
    user: { id: 1, name: "Test User", username: "testuser", avatar_url: "" },
    project: {
      id: 1,
      name: "project",
      path_with_namespace: "group/project",
      web_url: "https://gitlab.com/group/project",
      default_branch: "main",
    },
    object_attributes: {
      id: 100,
      iid: 1,
      title: "Test MR",
      description: `@${getGitLabBotName()} please review`,
      state: "opened",
      action: "open",
      source_branch: "feature",
      target_branch: "main",
      url: "https://gitlab.com/group/project/-/merge_requests/1",
      last_commit: { id: "abc123", message: "test commit" },
      author_id: 1,
    },
    ...overrides,
  };
}

function makeIssueEvent(overrides: Partial<IssueEvent> = {}): IssueEvent {
  return {
    object_kind: "issue",
    event_type: "issue",
    user: { id: 1, name: "Test User", username: "testuser", avatar_url: "" },
    project: {
      id: 1,
      name: "project",
      path_with_namespace: "group/project",
      web_url: "https://gitlab.com/group/project",
      default_branch: "main",
    },
    object_attributes: {
      id: 200,
      iid: 10,
      title: "Test Issue",
      description: `@${getGitLabBotName()} fix this`,
      state: "opened",
      action: "open",
      url: "https://gitlab.com/group/project/-/issues/10",
      author_id: 1,
    },
    ...overrides,
  };
}

function makeNoteEvent(overrides: Partial<NoteEvent> = {}): NoteEvent {
  return {
    object_kind: "note",
    event_type: "note",
    user: { id: 1, name: "Test User", username: "testuser", avatar_url: "" },
    project: {
      id: 1,
      name: "project",
      path_with_namespace: "group/project",
      web_url: "https://gitlab.com/group/project",
      default_branch: "main",
    },
    object_attributes: {
      id: 300,
      note: `@${getGitLabBotName()} can you help?`,
      noteable_type: "MergeRequest",
      noteable_id: 100,
      url: "https://gitlab.com/group/project/-/merge_requests/1#note_300",
      author_id: 1,
      type: null,
    },
    merge_request: {
      id: 100,
      iid: 1,
      title: "Test MR",
      description: "test",
      state: "opened",
      action: "open",
      source_branch: "feature",
      target_branch: "main",
      url: "https://gitlab.com/group/project/-/merge_requests/1",
      last_commit: null,
      author_id: 1,
    },
    ...overrides,
  };
}

function makePipelineEvent(overrides: Partial<PipelineEvent> = {}): PipelineEvent {
  return {
    object_kind: "pipeline",
    event_type: "pipeline",
    user: { id: 1, name: "Test User", username: "testuser", avatar_url: "" },
    project: {
      id: 1,
      name: "project",
      path_with_namespace: "group/project",
      web_url: "https://gitlab.com/group/project",
      default_branch: "main",
    },
    object_attributes: {
      id: 400,
      ref: "feature",
      status: "failed",
      source: "push",
      detailed_status: "failed",
    },
    merge_request: {
      id: 100,
      iid: 1,
      title: "Test MR",
      url: "https://gitlab.com/group/project/-/merge_requests/1",
      source_branch: "feature",
      target_branch: "main",
    },
    ...overrides,
  };
}

function createTrackedTask(iid: number, kind: "mr" | "issue") {
  return createTaskExtended(`Tracked ${kind} ${iid}`, {
    source: "gitlab",
    vcsProvider: "gitlab",
    vcsRepo: "group/project",
    vcsNumber: iid,
    contextKey: gitlabContextKey({ projectId: 1, kind, iid }),
    agentId: "lead-gl-001",
  });
}

// ── Setup / Teardown ──

beforeAll(async () => {
  try {
    await unlink(TEST_DB_PATH);
  } catch {}
  initDb(TEST_DB_PATH);
  // Mentions need a linked or allowed sender; these fixture senders are unlinked.
  process.env.GITLAB_ALLOWED_SENDERS = "testuser,inlineuser,noteghost";

  await createAgent({
    id: "lead-gl-001",
    name: "GitLabTestLead",
    status: "idle",
    isLead: true,
  });
});

afterAll(async () => {
  delete process.env.GITLAB_ALLOWED_SENDERS;
  closeDb();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(`${TEST_DB_PATH}${suffix}`);
    } catch {}
  }
});

// ═══════════════════════════════════════════════════════
// handleMergeRequest
// ═══════════════════════════════════════════════════════

describe("handleMergeRequest", () => {
  test("creates a task when MR is opened with bot mention", async () => {
    const event = makeMREvent({
      object_attributes: {
        id: 101,
        iid: 50,
        title: "MR with mention",
        description: `@${getGitLabBotName()} review this please`,
        state: "opened",
        action: "open",
        source_branch: "feat-a",
        target_branch: "main",
        url: "https://gitlab.com/group/project/-/merge_requests/50",
        last_commit: null,
        author_id: 1,
      },
    });

    const result = await handleMergeRequest(event);
    expect(result.created).toBe(true);
    expect(result.taskId).toBeDefined();

    // Verify task has correct vcs fields
    const task = await getTaskById(result.taskId!);
    expect(task).not.toBeNull();
    expect(task?.source).toBe("gitlab");
    expect(task?.vcsProvider).toBe("gitlab");
    expect(task?.vcsRepo).toBe("group/project");
    expect(task?.vcsNumber).toBe(50);
    expect(task?.vcsEventType).toBe("merge_request");
  });

  test("skips MR opened without bot mention", async () => {
    const event = makeMREvent({
      object_attributes: {
        id: 102,
        iid: 51,
        title: "MR without mention",
        description: "Just a regular MR",
        state: "opened",
        action: "open",
        source_branch: "feat-b",
        target_branch: "main",
        url: "https://gitlab.com/group/project/-/merge_requests/51",
        last_commit: null,
        author_id: 1,
      },
    });

    const result = await handleMergeRequest(event);
    expect(result.created).toBe(false);
  });

  test("cancels task when MR is closed", async () => {
    // Create an active task for MR #60
    await createTaskExtended("[GitLab MR #60] Test", {
      source: "gitlab",
      vcsProvider: "gitlab",
      vcsRepo: "group/project",
      vcsEventType: "merge_request",
      vcsNumber: 60,
      vcsAuthor: "testuser",
      vcsUrl: "https://gitlab.com/group/project/-/merge_requests/60",
      agentId: "lead-gl-001",
    });

    const existing = await findTaskByVcs("group/project", 60, "gitlab");
    expect(existing).not.toBeNull();

    const event = makeMREvent({
      object_attributes: {
        id: 103,
        iid: 60,
        title: "MR to close",
        description: null,
        state: "closed",
        action: "close",
        source_branch: "feat-c",
        target_branch: "main",
        url: "https://gitlab.com/group/project/-/merge_requests/60",
        last_commit: null,
        author_id: 1,
      },
    });

    const result = await handleMergeRequest(event);
    expect(result.created).toBe(false);

    // Task should be failed/cancelled
    const task = await getTaskById(existing!.id);
    expect(task?.status).toBe("failed");
  });

  test("cancels task when MR is merged", async () => {
    await createTaskExtended("[GitLab MR #61] Test merge", {
      source: "gitlab",
      vcsProvider: "gitlab",
      vcsRepo: "group/project",
      vcsEventType: "merge_request",
      vcsNumber: 61,
      vcsUrl: "https://gitlab.com/group/project/-/merge_requests/61",
      agentId: "lead-gl-001",
    });

    const event = makeMREvent({
      object_attributes: {
        id: 104,
        iid: 61,
        title: "MR to merge",
        description: null,
        state: "merged",
        action: "merge",
        source_branch: "feat-d",
        target_branch: "main",
        url: "https://gitlab.com/group/project/-/merge_requests/61",
        last_commit: null,
        author_id: 1,
      },
    });

    const result = await handleMergeRequest(event);
    expect(result.created).toBe(false);

    const existing = await findTaskByVcs("group/project", 61, "gitlab");
    // Should no longer be active (findTaskByVcs filters out completed/failed)
    expect(existing).toBeNull();
  });

  test("a merge cancels every active task for the MR, not only the newest", async () => {
    const mrTask = await createTaskExtended("[GitLab MR #62] Test", {
      source: "gitlab",
      vcsProvider: "gitlab",
      vcsRepo: "group/project",
      vcsEventType: "merge_request",
      vcsNumber: 62,
      agentId: "lead-gl-001",
    });
    const noteTask = await createTaskExtended("[GitLab MR #62] Comment", {
      source: "gitlab",
      vcsProvider: "gitlab",
      vcsRepo: "group/project",
      vcsEventType: "note_on_mr",
      vcsNumber: 62,
      agentId: "lead-gl-001",
      parentTaskId: mrTask.id,
    });

    const event = makeMREvent({
      object_attributes: {
        id: 105,
        iid: 62,
        title: "MR to merge",
        description: null,
        state: "merged",
        action: "merge",
        source_branch: "feat-e",
        target_branch: "main",
        url: "https://gitlab.com/group/project/-/merge_requests/62",
        last_commit: null,
        author_id: 1,
      },
    });
    await handleMergeRequest(event);

    for (const id of [mrTask.id, noteTask.id]) {
      const task = await getTaskById(id);
      expect(task?.status).toBe("failed");
      expect(task?.statusKind).toBe("external");
      expect(task?.failureReason).toBe("MR was merged");
    }
  });

  test("closing MR !5 leaves issue #5 and its notes active", async () => {
    // GitLab issue and MR iids are separate sequences: issue #5 and MR !5 coexist.
    const issue = await handleIssue(
      makeIssueEvent({
        object_attributes: {
          id: 205,
          iid: 5,
          title: "Issue five",
          description: `@${getGitLabBotName()} fix this`,
          state: "opened",
          action: "open",
          url: "https://gitlab.com/group/project/-/issues/5",
          author_id: 1,
        },
      }),
    );
    const issueNote = await handleNote(
      makeNoteEvent({
        object_attributes: {
          id: 395,
          note: `@${getGitLabBotName()} any update?`,
          noteable_type: "Issue",
          noteable_id: 205,
          url: "https://gitlab.com/group/project/-/issues/5#note_395",
          author_id: 1,
          type: null,
        },
        merge_request: undefined,
        issue: {
          id: 205,
          iid: 5,
          title: "Issue five",
          description: null,
          state: "opened",
          action: "open",
          url: "https://gitlab.com/group/project/-/issues/5",
          author_id: 1,
        },
      }),
    );
    const mr = await handleMergeRequest(
      makeMREvent({
        object_attributes: {
          id: 155,
          iid: 5,
          title: "MR five",
          description: `@${getGitLabBotName()} please review`,
          state: "opened",
          action: "open",
          source_branch: "feat-five",
          target_branch: "main",
          url: "https://gitlab.com/group/project/-/merge_requests/5",
          last_commit: null,
          author_id: 1,
        },
      }),
    );
    const mrNote = await handleNote(
      makeNoteEvent({
        object_attributes: {
          id: 396,
          note: `@${getGitLabBotName()} looks good?`,
          noteable_type: "MergeRequest",
          noteable_id: 155,
          url: "https://gitlab.com/group/project/-/merge_requests/5#note_396",
          author_id: 1,
          type: null,
        },
        merge_request: {
          id: 155,
          iid: 5,
          title: "MR five",
          description: null,
          state: "opened",
          action: "open",
          source_branch: "feat-five",
          target_branch: "main",
          url: "https://gitlab.com/group/project/-/merge_requests/5",
          last_commit: null,
          author_id: 1,
        },
      }),
    );
    // A pre-contextKey issue row must not be swept up either.
    const legacyIssue = await createTaskExtended("[GitLab Issue #5] Legacy", {
      source: "gitlab",
      vcsProvider: "gitlab",
      vcsRepo: "group/project",
      vcsEventType: "issue",
      vcsNumber: 5,
      agentId: "lead-gl-001",
    });
    for (const r of [issue, issueNote, mr, mrNote]) expect(r.created).toBe(true);

    await handleMergeRequest(
      makeMREvent({
        object_attributes: {
          id: 155,
          iid: 5,
          title: "MR five",
          description: null,
          state: "closed",
          action: "close",
          source_branch: "feat-five",
          target_branch: "main",
          url: "https://gitlab.com/group/project/-/merge_requests/5",
          last_commit: null,
          author_id: 1,
        },
      }),
    );

    for (const id of [mr.taskId!, mrNote.taskId!]) {
      const task = await getTaskById(id);
      expect(task?.status).toBe("failed");
      expect(task?.failureReason).toBe("MR was closed");
    }
    for (const id of [issue.taskId!, issueNote.taskId!, legacyIssue.id]) {
      const task = await getTaskById(id);
      expect(task?.status).not.toBe("failed");
    }
  });

  test("reads GITLAB_BOT_NAME at match time, so a config reload applies", async () => {
    const mrEvent = (iid: number, description: string) =>
      makeMREvent({
        object_attributes: {
          id: 1000 + iid,
          iid,
          title: "MR for renamed bot",
          description,
          state: "opened",
          action: "open",
          source_branch: "feat-renamed",
          target_branch: "main",
          url: `https://gitlab.com/group/project/-/merge_requests/${iid}`,
          last_commit: null,
          author_id: 1,
        },
      });
    process.env.GITLAB_BOT_NAME = "renamed-bot";
    try {
      expect((await handleMergeRequest(mrEvent(63, "@renamed-bot review"))).created).toBe(true);
      expect((await handleMergeRequest(mrEvent(64, "@agent-swarm-bot review"))).created).toBe(
        false,
      );
    } finally {
      delete process.env.GITLAB_BOT_NAME;
    }
  });

  test("an MR update ignores an active task for the same-numbered issue", async () => {
    const issue = await createTrackedTask(65, "issue");
    const event = makeMREvent({
      object_attributes: {
        id: 105,
        iid: 65,
        title: "Updated MR",
        description: `@${getGitLabBotName()} review`,
        state: "opened",
        action: "update",
        source_branch: "feat-e",
        target_branch: "main",
        url: "https://gitlab.com/group/project/-/merge_requests/65",
        last_commit: null,
        author_id: 1,
      },
    });

    const log = spyOn(console, "log");
    try {
      expect(await handleMergeRequest(event)).toEqual({ created: false });
      expect(log).not.toHaveBeenCalledWith(expect.stringContaining(issue.id));
    } finally {
      log.mockRestore();
    }
  });

  test("deduplicates identical MR events", async () => {
    const event = makeMREvent({
      object_attributes: {
        id: 106,
        iid: 70,
        title: "Dedup MR",
        description: `@${getGitLabBotName()} review`,
        state: "opened",
        action: "open",
        source_branch: "feat-dedup",
        target_branch: "main",
        url: "https://gitlab.com/group/project/-/merge_requests/70",
        last_commit: null,
        author_id: 1,
      },
    });

    const first = await handleMergeRequest(event);
    expect(first.created).toBe(true);

    // Same event again should be deduped
    const second = await handleMergeRequest(event);
    expect(second.created).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════
// handleIssue
// ═══════════════════════════════════════════════════════

describe("handleIssue", () => {
  test("creates a task when issue is opened with bot mention", async () => {
    const event = makeIssueEvent({
      object_attributes: {
        id: 201,
        iid: 20,
        title: "Issue with mention",
        description: `@${getGitLabBotName()} implement this feature`,
        state: "opened",
        action: "open",
        url: "https://gitlab.com/group/project/-/issues/20",
        author_id: 1,
      },
    });

    const result = await handleIssue(event);
    expect(result.created).toBe(true);
    expect(result.taskId).toBeDefined();

    const task = await getTaskById(result.taskId!);
    expect(task?.source).toBe("gitlab");
    expect(task?.vcsProvider).toBe("gitlab");
    expect(task?.vcsNumber).toBe(20);
    expect(task?.vcsEventType).toBe("issue");
  });

  test("creates a task when bot is assigned to issue", async () => {
    const event = makeIssueEvent({
      object_attributes: {
        id: 202,
        iid: 21,
        title: "Issue with assignment",
        description: "No mention here",
        state: "opened",
        action: "open",
        url: "https://gitlab.com/group/project/-/issues/21",
        author_id: 1,
      },
      assignees: [{ id: 99, name: "Bot", username: getGitLabBotName(), avatar_url: "" }],
    });

    const result = await handleIssue(event);
    expect(result.created).toBe(true);
  });

  test("skips issue without bot mention or assignment", async () => {
    const event = makeIssueEvent({
      object_attributes: {
        id: 203,
        iid: 22,
        title: "Issue without mention",
        description: "Just a regular issue",
        state: "opened",
        action: "open",
        url: "https://gitlab.com/group/project/-/issues/22",
        author_id: 1,
      },
    });

    const result = await handleIssue(event);
    expect(result.created).toBe(false);
  });

  test("cancels task when issue is closed", async () => {
    await createTaskExtended("[GitLab Issue #30] Test close", {
      source: "gitlab",
      vcsProvider: "gitlab",
      vcsRepo: "group/project",
      vcsEventType: "issue",
      vcsNumber: 30,
      vcsUrl: "https://gitlab.com/group/project/-/issues/30",
      agentId: "lead-gl-001",
    });

    const event = makeIssueEvent({
      object_attributes: {
        id: 204,
        iid: 30,
        title: "Closed issue",
        description: null,
        state: "closed",
        action: "close",
        url: "https://gitlab.com/group/project/-/issues/30",
        author_id: 1,
      },
    });

    const result = await handleIssue(event);
    expect(result.created).toBe(false);

    // Task should no longer be active
    const task = await findTaskByVcs("group/project", 30, "gitlab");
    expect(task).toBeNull();
  });

  test("closing issue #6 fails the issue task, not the newer MR !6 task", async () => {
    const issue = await handleIssue(
      makeIssueEvent({
        object_attributes: {
          id: 206,
          iid: 6,
          title: "Issue six",
          description: `@${getGitLabBotName()} fix this`,
          state: "opened",
          action: "open",
          url: "https://gitlab.com/group/project/-/issues/6",
          author_id: 1,
        },
      }),
    );
    // Created second, so it is the newest row for vcsNumber 6.
    const mr = await handleMergeRequest(
      makeMREvent({
        object_attributes: {
          id: 156,
          iid: 6,
          title: "MR six",
          description: `@${getGitLabBotName()} please review`,
          state: "opened",
          action: "open",
          source_branch: "feat-six",
          target_branch: "main",
          url: "https://gitlab.com/group/project/-/merge_requests/6",
          last_commit: null,
          author_id: 1,
        },
      }),
    );
    expect(issue.created && mr.created).toBe(true);

    await handleIssue(
      makeIssueEvent({
        object_attributes: {
          id: 206,
          iid: 6,
          title: "Issue six",
          description: null,
          state: "closed",
          action: "close",
          url: "https://gitlab.com/group/project/-/issues/6",
          author_id: 1,
        },
      }),
    );

    expect((await getTaskById(issue.taskId!))?.failureReason).toBe("Issue was closed");
    expect((await getTaskById(issue.taskId!))?.statusKind).toBe("external");
    expect((await getTaskById(mr.taskId!))?.status).not.toBe("failed");
  });
});

// ═══════════════════════════════════════════════════════
// handleNote
// ═══════════════════════════════════════════════════════

describe("handleNote", () => {
  test("an MR mention creates a standalone task when only the issue is tracked", async () => {
    await createTrackedTask(80, "issue");
    const event = makeNoteEvent({
      object_attributes: {
        id: 301,
        note: `@${getGitLabBotName()} please check this code`,
        noteable_type: "MergeRequest",
        noteable_id: 100,
        url: "https://gitlab.com/group/project/-/merge_requests/1#note_301",
        author_id: 1,
        type: null,
      },
      merge_request: {
        id: 100,
        iid: 80,
        title: "MR for note",
        description: "test",
        state: "opened",
        action: "open",
        source_branch: "feat",
        target_branch: "main",
        url: "https://gitlab.com/group/project/-/merge_requests/80",
        last_commit: null,
        author_id: 1,
      },
    });

    const result = await handleNote(event);
    expect(result.created).toBe(true);

    const task = await getTaskById(result.taskId!);
    expect(task?.vcsProvider).toBe("gitlab");
    expect(task?.vcsEventType).toBe("note_on_mr");
    expect(task?.vcsNumber).toBe(80);
    expect(task?.parentTaskId).toBeUndefined();
    expect(task?.task).not.toContain("There's an active task");
  });

  test("an issue mention creates a standalone task when only the MR is tracked", async () => {
    await createTrackedTask(40, "mr");
    const event = makeNoteEvent({
      object_attributes: {
        id: 302,
        note: `@${getGitLabBotName()} what do you think?`,
        noteable_type: "Issue",
        noteable_id: 200,
        url: "https://gitlab.com/group/project/-/issues/40#note_302",
        author_id: 1,
        type: null,
      },
      merge_request: undefined,
      issue: {
        id: 200,
        iid: 40,
        title: "Issue for note",
        description: "test issue",
        state: "opened",
        action: "open",
        url: "https://gitlab.com/group/project/-/issues/40",
        author_id: 1,
      },
    });

    const result = await handleNote(event);
    expect(result.created).toBe(true);

    const task = await getTaskById(result.taskId!);
    expect(task?.vcsEventType).toBe("note_on_issue");
    expect(task?.vcsNumber).toBe(40);
    expect(task?.parentTaskId).toBeUndefined();
    expect(task?.task).not.toContain("There's an active task");
  });

  test("skips note without bot mention", async () => {
    const event = makeNoteEvent({
      object_attributes: {
        id: 303,
        note: "This is a regular comment without mentioning the bot",
        noteable_type: "MergeRequest",
        noteable_id: 100,
        url: "https://gitlab.com/group/project/-/merge_requests/1#note_303",
        author_id: 1,
        type: null,
      },
    });

    const result = await handleNote(event);
    expect(result.created).toBe(false);
  });

  test.each([
    { id: 370, note: "@agent-swarm-bot-two please review", context: null },
    { id: 371, note: "@agent-swarm-bot please review", context: "please review" },
    { id: 372, note: "@agent-swarm-bot,", context: "," },
    { id: 373, note: "@agent-swarm-bot:", context: ":" },
    { id: 374, note: "hi @agent-swarm-bot", context: "hi" },
    {
      id: 375,
      note: "@AGENT-SWARM-BOT ask @agent-swarm-bot-two to help @agent-swarm-bot",
      context: "ask @agent-swarm-bot-two to help",
    },
    { id: 376, botName: "swarm.bot", note: "@swarmXbot please review", context: null },
    { id: 377, botName: "swarm.bot", note: "@swarm.bot please review", context: "please review" },
  ])("matches and strips only exact bot mentions in '$note'", async ({
    id,
    botName,
    note,
    context,
  }) => {
    const savedBotName = process.env.GITLAB_BOT_NAME;
    process.env.GITLAB_BOT_NAME = botName ?? "agent-swarm-bot";
    try {
      const event = makeNoteEvent();
      event.object_attributes = { ...event.object_attributes, id, note };
      const result = await handleNote(event);

      expect(result.created).toBe(context !== null);
      if (context !== null) {
        const task = await getTaskById(result.taskId!);
        expect(task?.task).toContain(`\nComment:\n${context}\n`);
      }
    } finally {
      if (savedBotName === undefined) delete process.env.GITLAB_BOT_NAME;
      else process.env.GITLAB_BOT_NAME = savedBotName;
    }
  });

  test("ignores note on unsupported noteable types", async () => {
    const event = makeNoteEvent({
      object_attributes: {
        id: 304,
        note: `@${getGitLabBotName()} review this commit`,
        noteable_type: "Commit",
        noteable_id: 999,
        url: "https://gitlab.com/group/project/-/commit/abc#note_304",
        author_id: 1,
        type: null,
      },
      merge_request: undefined,
      issue: undefined,
    });

    const result = await handleNote(event);
    expect(result.created).toBe(false);
  });

  test.each([
    { noteable: "MergeRequest", iid: 85 },
    { noteable: "Issue", iid: 86 },
  ] as const)("$noteable notes find their older task when both entities are tracked", async ({
    noteable,
    iid,
  }) => {
    // Legacy tasks have no context key and still qualify by their event type.
    const isMr = noteable === "MergeRequest";
    const parent = await createTaskExtended("Legacy parent", {
      source: "gitlab",
      vcsProvider: "gitlab",
      vcsRepo: "group/project",
      vcsNumber: iid,
      vcsEventType: isMr ? "merge_request" : "issue",
      agentId: "lead-gl-001",
    });
    await getDbClient().run("UPDATE agent_tasks SET createdAt = ? WHERE id = ?", [
      "2020-01-01T00:00:00.000Z",
      parent.id,
    ]);
    await createTrackedTask(iid, isMr ? "issue" : "mr");

    const event = makeNoteEvent();
    event.object_attributes.id = 1000 + iid;
    event.object_attributes.noteable_type = noteable;
    event.merge_request = isMr ? { ...makeMREvent().object_attributes, iid } : undefined;
    event.issue = isMr ? undefined : { ...makeIssueEvent().object_attributes, iid };
    const result = await handleNote(event);
    expect(result.created).toBe(true);
    const task = await getTaskById(result.taskId!);
    expect(task?.parentTaskId).toBe(parent.id);
    expect(task?.task).toContain(`There's an active task (${parent.id})`);
  });
});

// ═══════════════════════════════════════════════════════
// handlePipeline
// ═══════════════════════════════════════════════════════

describe("handlePipeline", () => {
  test("parents a failed pipeline to its MR even when the issue task is newer", async () => {
    const mr = await createTaskExtended("[GitLab MR #90] Pipeline test", {
      source: "gitlab",
      vcsProvider: "gitlab",
      vcsRepo: "group/project",
      vcsEventType: "merge_request",
      vcsNumber: 90,
      vcsUrl: "https://gitlab.com/group/project/-/merge_requests/90",
      agentId: "lead-gl-001",
    });
    await getDbClient().run("UPDATE agent_tasks SET createdAt = ? WHERE id = ?", [
      "2020-01-01T00:00:00.000Z",
      mr.id,
    ]);
    await createTrackedTask(90, "issue");

    const event = makePipelineEvent({
      object_attributes: {
        id: 401,
        ref: "feature",
        status: "failed",
        source: "push",
        detailed_status: "failed",
      },
      merge_request: {
        id: 100,
        iid: 90,
        title: "MR with pipeline",
        url: "https://gitlab.com/group/project/-/merge_requests/90",
        source_branch: "feature",
        target_branch: "main",
      },
    });

    const result = await handlePipeline(event);
    expect(result.created).toBe(true);

    const task = await getTaskById(result.taskId!);
    expect(task?.vcsProvider).toBe("gitlab");
    expect(task?.vcsEventType).toBe("pipeline");
    expect(task?.parentTaskId).toBe(mr.id);
  });

  test("skips successful pipeline", async () => {
    const event = makePipelineEvent({
      object_attributes: {
        id: 402,
        ref: "feature",
        status: "success",
        source: "push",
        detailed_status: "passed",
      },
    });

    const result = await handlePipeline(event);
    expect(result.created).toBe(false);
  });

  test("skips failed pipeline without associated MR", async () => {
    const event = makePipelineEvent({
      merge_request: undefined,
    });

    const result = await handlePipeline(event);
    expect(result.created).toBe(false);
  });

  test("skips a failed MR pipeline when only the same-numbered issue is tracked", async () => {
    await createTrackedTask(999, "issue");
    const event = makePipelineEvent({
      object_attributes: {
        id: 403,
        ref: "feature",
        status: "failed",
        source: "push",
        detailed_status: "failed",
      },
      merge_request: {
        id: 999,
        iid: 999,
        title: "MR without task",
        url: "https://gitlab.com/group/project/-/merge_requests/999",
        source_branch: "no-task",
        target_branch: "main",
      },
    });

    const result = await handlePipeline(event);
    expect(result.created).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════
// Identity resolution (step-4)
// ═══════════════════════════════════════════════════════

const UNMAPPED_NS = "integration:unmapped:gitlab";

async function clearUnmapped(username: string) {
  await deleteKv(UNMAPPED_NS, `${username}:meta`);
  await deleteKv(UNMAPPED_NS, `${username}:count`);
}

async function getUnmappedCount(username: string): Promise<number> {
  const row = await getKv(UNMAPPED_NS, `${username}:count`);
  if (!row) return 0;
  if (row.valueType !== "integer") throw new Error("unexpected valueType");
  return row.value as number;
}

async function getUnmappedMeta(username: string): Promise<Record<string, unknown> | null> {
  const row = await getKv(UNMAPPED_NS, `${username}:meta`);
  if (!row) return null;
  return row.value as Record<string, unknown>;
}

async function countExternalIds(): Promise<number> {
  const row = await getDbClient().get<{ c: number }>("SELECT COUNT(*) AS c FROM user_external_ids");
  return row?.c ?? 0;
}

describe("identity resolution — MR handler", () => {
  beforeEach(async () => {
    await clearUnmapped("knownuser");
    await clearUnmapped("inlineuser");
    await clearUnmapped("ghostuser");
    await clearUnmapped("emptyemail");
  });

  test("known GitLab user → requestedByUserId populated, no unmapped entry", async () => {
    const known = await createUser({ name: "Known User" });
    await linkIdentity(known.id, "gitlab", "knownuser", { kind: "system", id: "test" });

    const event = makeMREvent({
      user: { id: 11, name: "Known User", username: "knownuser", avatar_url: "" },
      object_attributes: {
        id: 901,
        iid: 901,
        title: "Known MR",
        description: `@${getGitLabBotName()} review`,
        state: "opened",
        action: "open",
        source_branch: "feat-known",
        target_branch: "main",
        url: "https://gitlab.com/group/project/-/merge_requests/901",
        last_commit: null,
        author_id: 11,
      },
    });

    const result = await handleMergeRequest(event);
    expect(result.created).toBe(true);

    const task = await getTaskById(result.taskId!);
    expect(task?.requestedByUserId).toBe(known.id);

    expect(await getUnmappedMeta("knownuser")).toBeNull();
    expect(await getUnmappedCount("knownuser")).toBe(0);
  });

  test("unknown user WITH inline email → auto-create user + link identity, no unmapped entry", async () => {
    const beforeExt = await countExternalIds();
    expect(await findUserByExternalId("gitlab", "inlineuser")).toBeNull();

    const event = makeMREvent({
      user: {
        id: 12,
        name: "Inline User",
        username: "inlineuser",
        avatar_url: "",
        email: "inline@example.com",
      },
      object_attributes: {
        id: 902,
        iid: 902,
        title: "Inline-email MR",
        description: `@${getGitLabBotName()} please`,
        state: "opened",
        action: "open",
        source_branch: "feat-inline",
        target_branch: "main",
        url: "https://gitlab.com/group/project/-/merge_requests/902",
        last_commit: null,
        author_id: 12,
      },
    });

    const result = await handleMergeRequest(event);
    expect(result.created).toBe(true);

    const user = await findUserByExternalId("gitlab", "inlineuser");
    expect(user).not.toBeNull();
    expect(user?.email).toBe("inline@example.com");
    expect(user?.name).toBe("Inline User");

    const task = await getTaskById(result.taskId!);
    expect(task?.requestedByUserId).toBe(user!.id);

    // user_external_ids gained exactly one row for this auto-link.
    expect(await countExternalIds()).toBe(beforeExt + 1);

    // No unmapped entry written.
    expect(await getUnmappedMeta("inlineuser")).toBeNull();
    expect(await getUnmappedCount("inlineuser")).toBe(0);
  });

  test("unknown user WITHOUT email → unmapped kv rows, no task", async () => {
    const event = makeMREvent({
      user: { id: 13, name: "Ghost", username: "ghostuser", avatar_url: "" },
      object_attributes: {
        id: 903,
        iid: 903,
        title: "Ghost MR",
        description: `@${getGitLabBotName()} ping`,
        state: "opened",
        action: "open",
        source_branch: "feat-ghost",
        target_branch: "main",
        url: "https://gitlab.com/group/project/-/merge_requests/903",
        last_commit: null,
        author_id: 13,
      },
    });

    const result = await handleMergeRequest(event);
    expect(result.created).toBe(false);

    const meta = await getUnmappedMeta("ghostuser");
    expect(meta).not.toBeNull();
    expect(meta?.sampleEventType).toBe("merge_request");
    expect(typeof meta?.lastSeenAt).toBe("string");
    expect((meta?.sampleContext as string).startsWith("MR !903:")).toBe(true);

    expect(await getUnmappedCount("ghostuser")).toBe(1);
  });

  test("repeat unmapped events bump count to 2", async () => {
    for (let i = 0; i < 2; i++) {
      const event = makeMREvent({
        user: { id: 13, name: "Ghost", username: "ghostuser", avatar_url: "" },
        object_attributes: {
          id: 910 + i,
          iid: 910 + i,
          title: `Ghost MR ${i}`,
          description: `@${getGitLabBotName()} ping`,
          state: "opened",
          action: "open",
          source_branch: `feat-g-${i}`,
          target_branch: "main",
          url: `https://gitlab.com/group/project/-/merge_requests/${910 + i}`,
          last_commit: null,
          author_id: 13,
        },
      });
      await handleMergeRequest(event);
    }

    expect(await getUnmappedCount("ghostuser")).toBe(2);
  });

  test("empty-string email falls through to unmapped (Q17 manual-verify guard)", async () => {
    const event = makeMREvent({
      user: {
        id: 14,
        name: "Empty Email",
        username: "emptyemail",
        avatar_url: "",
        email: "",
      },
      object_attributes: {
        id: 920,
        iid: 920,
        title: "Empty email MR",
        description: `@${getGitLabBotName()} review`,
        state: "opened",
        action: "open",
        source_branch: "feat-empty",
        target_branch: "main",
        url: "https://gitlab.com/group/project/-/merge_requests/920",
        last_commit: null,
        author_id: 14,
      },
    });

    const result = await handleMergeRequest(event);
    expect(result.created).toBe(false);

    // No auto-link should have occurred — no `user_external_ids` row for 'emptyemail'.
    expect(await findUserByExternalId("gitlab", "emptyemail")).toBeNull();

    // Unmapped kv rows should be present.
    expect(await getUnmappedMeta("emptyemail")).not.toBeNull();
    expect(await getUnmappedCount("emptyemail")).toBe(1);
  });
});

describe("identity resolution — Issue handler", () => {
  beforeEach(async () => {
    await clearUnmapped("issueghost");
  });

  test("unknown user WITHOUT email → unmapped entry tagged 'issue', no task", async () => {
    const event = makeIssueEvent({
      user: { id: 21, name: "Issue Ghost", username: "issueghost", avatar_url: "" },
      object_attributes: {
        id: 950,
        iid: 950,
        title: "Ghost issue",
        description: `@${getGitLabBotName()} fix`,
        state: "opened",
        action: "open",
        url: "https://gitlab.com/group/project/-/issues/950",
        author_id: 21,
      },
    });

    const result = await handleIssue(event);
    expect(result.created).toBe(false);

    const meta = await getUnmappedMeta("issueghost");
    expect(meta).not.toBeNull();
    expect(meta?.sampleEventType).toBe("issue");
    expect((meta?.sampleContext as string).startsWith("Issue #950:")).toBe(true);
    expect(await getUnmappedCount("issueghost")).toBe(1);
  });
});

describe("identity resolution — Note handler", () => {
  beforeEach(async () => {
    await clearUnmapped("noteghost");
  });

  test("unknown user WITHOUT email → unmapped entry tagged 'note'", async () => {
    const noteBody = `@${getGitLabBotName()} can you look at this comment that is somewhat longer than usual to verify the slice(0,100) truncation downstream`;
    const event = makeNoteEvent({
      user: { id: 31, name: "Note Ghost", username: "noteghost", avatar_url: "" },
      object_attributes: {
        id: 960,
        note: noteBody,
        noteable_type: "MergeRequest",
        noteable_id: 100,
        url: "https://gitlab.com/group/project/-/merge_requests/1#note_960",
        author_id: 31,
        type: null,
      },
      merge_request: {
        id: 100,
        iid: 960,
        title: "Note Ghost MR",
        description: "",
        state: "opened",
        action: "open",
        source_branch: "feat-noteghost",
        target_branch: "main",
        url: "https://gitlab.com/group/project/-/merge_requests/960",
        last_commit: null,
        author_id: 31,
      },
    });

    const result = await handleNote(event);
    expect(result.created).toBe(true);

    const meta = await getUnmappedMeta("noteghost");
    expect(meta).not.toBeNull();
    expect(meta?.sampleEventType).toBe("note");
    expect((meta?.sampleContext as string).length).toBeLessThanOrEqual(100);
    expect((meta?.sampleContext as string).startsWith(`@${getGitLabBotName()}`)).toBe(true);
    expect(await getUnmappedCount("noteghost")).toBe(1);

    // The dead-coded `_requestedByUserId` is now wired: undefined for an
    // unresolvable sender, and the UNKNOWN sentinel (never the raw
    // username) is rendered as the comment author in the task text.
    const task = await getTaskById(result.taskId!);
    expect(task?.requestedByUserId).toBeFalsy();
    expect(task?.task).toContain("gitlab:noteghost (unknown user)");
    expect(task?.task).not.toContain("Note Ghost");
  });

  test("known GitLab user commenting -> requestedByUserId populated + rendered pair, never the raw username", async () => {
    const known = await createUser({ name: "Known Commenter" });
    await linkIdentity(known.id, "gitlab", "knowncommenter", { kind: "system", id: "test" });

    const event = makeNoteEvent({
      user: { id: 32, name: "Known Commenter", username: "knowncommenter", avatar_url: "" },
      object_attributes: {
        id: 961,
        note: `@${getGitLabBotName()} please take a look`,
        noteable_type: "MergeRequest",
        noteable_id: 101,
        url: "https://gitlab.com/group/project/-/merge_requests/2#note_961",
        author_id: 32,
        type: null,
      },
      merge_request: {
        id: 101,
        iid: 961,
        title: "Known Commenter MR",
        description: "",
        state: "opened",
        action: "open",
        source_branch: "feat-knowncommenter",
        target_branch: "main",
        url: "https://gitlab.com/group/project/-/merge_requests/961",
        last_commit: null,
        author_id: 32,
      },
    });

    const result = await handleNote(event);
    expect(result.created).toBe(true);

    const task = await getTaskById(result.taskId!);
    expect(task?.requestedByUserId).toBe(known.id);
    expect(task?.task).toContain("Known Commenter (gitlab:knowncommenter)");
  });
});

describe("identity resolution — Pipeline handler", () => {
  test("known GitLab user triggers pipeline -> requestedByUserId populated on the task", async () => {
    const known = await createUser({ name: "Pipeline Trigger" });
    await linkIdentity(known.id, "gitlab", "pipelinetrigger", { kind: "system", id: "test" });

    await createTaskExtended("[GitLab MR #970] Pipeline identity test", {
      source: "gitlab",
      vcsProvider: "gitlab",
      vcsRepo: "group/project",
      vcsEventType: "merge_request",
      vcsNumber: 970,
      vcsUrl: "https://gitlab.com/group/project/-/merge_requests/970",
      agentId: "lead-gl-001",
    });

    const event = makePipelineEvent({
      user: { id: 41, name: "Pipeline Trigger", username: "pipelinetrigger", avatar_url: "" },
      object_attributes: {
        id: 500,
        ref: "feature",
        status: "failed",
        source: "push",
        detailed_status: "failed",
      },
      merge_request: {
        id: 200,
        iid: 970,
        title: "MR with known pipeline trigger",
        url: "https://gitlab.com/group/project/-/merge_requests/970",
        source_branch: "feature",
        target_branch: "main",
      },
    });

    const result = await handlePipeline(event);
    expect(result.created).toBe(true);

    const task = await getTaskById(result.taskId!);
    expect(task?.requestedByUserId).toBe(known.id);
  });

  test("unknown GitLab user triggers pipeline -> requestedByUserId stays undefined", async () => {
    await createTaskExtended("[GitLab MR #971] Pipeline identity test", {
      source: "gitlab",
      vcsProvider: "gitlab",
      vcsRepo: "group/project",
      vcsEventType: "merge_request",
      vcsNumber: 971,
      vcsUrl: "https://gitlab.com/group/project/-/merge_requests/971",
      agentId: "lead-gl-001",
    });

    const event = makePipelineEvent({
      user: { id: 42, name: "Pipeline Ghost", username: "pipelineghost", avatar_url: "" },
      object_attributes: {
        id: 501,
        ref: "feature",
        status: "failed",
        source: "push",
        detailed_status: "failed",
      },
      merge_request: {
        id: 201,
        iid: 971,
        title: "MR with unknown pipeline trigger",
        url: "https://gitlab.com/group/project/-/merge_requests/971",
        source_branch: "feature",
        target_branch: "main",
      },
    });

    const result = await handlePipeline(event);
    expect(result.created).toBe(true);

    const task = await getTaskById(result.taskId!);
    expect(task?.requestedByUserId).toBeFalsy();
  });
});
