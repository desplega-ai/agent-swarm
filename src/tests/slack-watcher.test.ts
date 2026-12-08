import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { unlinkSync } from "node:fs";
import {
  closeDb,
  completeTask,
  createAgent,
  createLogEntry,
  createTaskExtended,
  failTask,
  getPendingSlackRelayTasks,
  getTaskById,
  initDb,
  insertTaskAttachment,
  setSlackMessageTracking,
  startTask,
  updateTaskProgress,
} from "../be/db";
import { getAgentDisplayName, getAgentEmoji } from "../slack/responses";
import {
  _getLastRenderedTree,
  _getTaskMessages,
  _getTaskToTree,
  _getTreeLastUpdateTime,
  _getTreeMessages,
  _postInitialDMTreeMessage,
  buildTreeNodes,
  processPendingSlackRelays,
  processTreeMessages,
  registerTreeMessage,
  startTaskWatcher,
  stopTaskWatcher,
} from "../slack/watcher";

process.env.SLACK_RENDER_V2 = "false";

const TEST_DB_PATH = "./test-slack-watcher.sqlite";

beforeAll(() => {
  initDb(TEST_DB_PATH);
});

afterAll(() => {
  stopTaskWatcher();
  closeDb();
  try {
    unlinkSync(TEST_DB_PATH);
    unlinkSync(`${TEST_DB_PATH}-wal`);
    unlinkSync(`${TEST_DB_PATH}-shm`);
  } catch {
    // ignore if files don't exist
  }
});

describe("watcher DB queries", () => {
  test("rehydrates tree message tracking from in-progress tasks after restart", async () => {
    const agent = await createAgent({
      name: "WatcherHydrateTreeAgent",
      isLead: false,
      status: "idle",
    });
    const task = await createTaskExtended("watcher hydrate tree test", {
      agentId: agent.id,
      source: "slack",
      slackChannelId: "C_HYDRATE_TREE",
      slackThreadTs: "1919191919.000001",
      slackUserId: "U_HYDRATE_TREE",
    });
    await startTask(task.id);

    const messageTs = "1919191919.000002";
    await registerTreeMessage(task.id, "C_HYDRATE_TREE", "1919191919.000001", messageTs);

    expect((await getTaskById(task.id))!.slackTreeRootMessageTs).toBe(messageTs);

    _getTreeMessages().clear();
    _getTaskToTree().clear();
    _getTaskMessages().clear();

    await startTaskWatcher(60000);
    stopTaskWatcher();

    const tree = _getTreeMessages().get(messageTs);
    expect(tree).toBeDefined();
    expect(tree!.channelId).toBe("C_HYDRATE_TREE");
    expect(tree!.threadTs).toBe("1919191919.000001");
    expect(tree!.rootTaskIds.has(task.id)).toBe(true);
    expect(_getTaskToTree().get(task.id)).toBe(messageTs);
    expect(_getTaskMessages().get(task.id)?.messageTs).toBe(messageTs);
  });

  test("rehydrates flat progress message tracking from in-progress tasks after restart", async () => {
    const agent = await createAgent({
      name: "WatcherHydrateFlatAgent",
      isLead: false,
      status: "idle",
    });
    const task = await createTaskExtended("watcher hydrate flat test", {
      agentId: agent.id,
      source: "slack",
      slackChannelId: "C_HYDRATE_FLAT",
      slackThreadTs: "2020202020.000001",
      slackUserId: "U_HYDRATE_FLAT",
    });
    await updateTaskProgress(task.id, "Halfway there");

    const messageTs = "2020202020.000002";
    await setSlackMessageTracking(task.id, { slackProgressMessageTs: messageTs });

    _getTreeMessages().clear();
    _getTaskToTree().clear();
    _getTaskMessages().clear();

    await startTaskWatcher(60000);
    stopTaskWatcher();

    expect(_getTreeMessages().has(messageTs)).toBe(false);
    expect(_getTaskToTree().has(task.id)).toBe(false);
    expect(_getTaskMessages().get(task.id)).toEqual({
      channelId: "C_HYDRATE_FLAT",
      threadTs: "2020202020.000001",
      messageTs,
    });
  });
});

describe("registerTreeMessage", () => {
  test("registers multiple tasks to the same tree message", async () => {
    const taskId1 = "bbbb0001-0000-0000-0000-000000000000";
    const taskId2 = "bbbb0002-0000-0000-0000-000000000000";
    const channelId = "C_REG2";
    const threadTs = "6666666666.000001";
    const messageTs = "6666666666.000002";

    await registerTreeMessage(taskId1, channelId, threadTs, messageTs);
    await registerTreeMessage(taskId2, channelId, threadTs, messageTs);

    const treeMessages = _getTreeMessages();
    const taskToTree = _getTaskToTree();

    const tree = treeMessages.get(messageTs);
    expect(tree).toBeDefined();
    expect(tree!.rootTaskIds.size).toBe(2);
    expect(tree!.rootTaskIds.has(taskId1)).toBe(true);
    expect(tree!.rootTaskIds.has(taskId2)).toBe(true);

    // Both tasks point to the same messageTs
    expect(taskToTree.get(taskId1)).toBe(messageTs);
    expect(taskToTree.get(taskId2)).toBe(messageTs);
  });
});

describe("buildTreeNodes", () => {
  test("returns nodes with children and registers children in taskToTree", async () => {
    const lead = await createAgent({ name: "TreeBuildLead2", isLead: true, status: "idle" });
    const worker = await createAgent({ name: "TreeBuildWorker", isLead: false, status: "idle" });

    const parent = await createTaskExtended("parent for tree nodes", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: "C_TREE_BUILD2",
      slackThreadTs: "9999999999.000001",
      slackUserId: "U_TREE_BUILD2",
    });

    const child = await createTaskExtended("child for tree nodes", {
      agentId: worker.id,
      source: "slack",
      parentTaskId: parent.id,
    });

    const messageTs = "9999999999.000002";
    await registerTreeMessage(parent.id, "C_TREE_BUILD2", "9999999999.000001", messageTs);

    const tree = _getTreeMessages().get(messageTs)!;
    const nodes = await buildTreeNodes(tree);

    expect(nodes.length).toBe(1);
    expect(nodes[0].taskId).toBe(parent.id);
    expect(nodes[0].agentName).toBe("TreeBuildLead2");
    expect(nodes[0].children.length).toBe(1);
    expect(nodes[0].children[0].taskId).toBe(child.id);
    expect(nodes[0].children[0].agentName).toBe("TreeBuildWorker");

    // Child should now be registered in taskToTree
    const taskToTree = _getTaskToTree();
    expect(taskToTree.get(child.id)).toBe(messageTs);
  });

  test("skips missing root tasks gracefully", async () => {
    const messageTs = "1111111111.999999";
    const fakeTaskId = "zzzzzzzz-0000-0000-0000-000000000000";
    await registerTreeMessage(fakeTaskId, "C_MISSING", "1111111111.000001", messageTs);

    const tree = _getTreeMessages().get(messageTs)!;
    const nodes = await buildTreeNodes(tree);

    // Missing task should be skipped, not crash
    expect(nodes.length).toBe(0);
  });

  test("populates attachments for completed nodes (root + child)", async () => {
    const lead = await createAgent({ name: "AttachLead", isLead: true, status: "idle" });
    const worker = await createAgent({ name: "AttachWorker", isLead: false, status: "idle" });

    const parent = await createTaskExtended("parent with attachments", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: "C_ATTACH",
      slackThreadTs: "2020202020.000001",
      slackUserId: "U_ATTACH",
    });
    const child = await createTaskExtended("child with attachments", {
      agentId: worker.id,
      source: "slack",
      parentTaskId: parent.id,
    });
    // Mark both completed so the watcher pulls their attachments.
    await completeTask(parent.id, "done");
    await completeTask(child.id, "done");

    await insertTaskAttachment({
      taskId: parent.id,
      agentId: lead.id,
      name: "parent-report.pdf",
      kind: "url",
      url: "https://example.com/parent.pdf",
    });
    await insertTaskAttachment({
      taskId: child.id,
      agentId: worker.id,
      name: "child-log.txt",
      kind: "agent-fs",
      path: "/logs/child.txt",
      orgId: "org-1",
      driveId: "drive-1",
    });

    for (const task of [parent, child]) {
      for (const intent of ["user-upload", "slack-file"]) {
        await insertTaskAttachment({
          taskId: task.id,
          name: "input.png",
          kind: "url",
          url: "https://example.com/input.png",
          intent,
        });
      }
    }

    const messageTs = "2020202020.000002";
    await registerTreeMessage(parent.id, "C_ATTACH", "2020202020.000001", messageTs);

    const tree = _getTreeMessages().get(messageTs)!;
    const nodes = await buildTreeNodes(tree);

    expect(nodes.length).toBe(1);
    expect(nodes[0].attachments?.length).toBe(1);
    expect(nodes[0].attachments?.[0].name).toBe("parent-report.pdf");
    expect(nodes[0].children.length).toBe(1);
    expect(nodes[0].children[0].attachments?.length).toBe(1);
    expect(nodes[0].children[0].attachments?.[0].orgId).toBe("org-1");
    expect(nodes[0].children[0].attachments?.[0].driveId).toBe("drive-1");
  });
});

// --- Phase 5: processTreeMessages tests ---

// Mock Slack API methods for tree message updates, DM posting, and assistant status
const mockChatUpdate = mock(() => Promise.resolve({ ok: true }));
const mockChatPostMessage = mock(() => Promise.resolve({ ok: true, ts: "mock.dm.tree.000001" }));
const mockSetStatus = mock(() => Promise.resolve({ ok: true }));
const mockReactionAdd = mock(() => Promise.resolve({ ok: true }));
const mockReactionRemove = mock(() => Promise.resolve({ ok: true }));

mock.module("../slack/app", () => ({
  getSlackApp: () => ({
    client: {
      chat: {
        update: mockChatUpdate,
        postMessage: mockChatPostMessage,
      },
      assistant: {
        threads: {
          setStatus: mockSetStatus,
        },
      },
      reactions: {
        add: mockReactionAdd,
        remove: mockReactionRemove,
      },
    },
  }),
}));

describe("durable terminal relay", () => {
  test("posts a pending obligation and marks it delivered", async () => {
    const agent = await createAgent({ name: "DurableRelayLead", isLead: true, status: "idle" });
    const task = await createTaskExtended("durable relay delivery", {
      agentId: agent.id,
      source: "slack",
      slackChannelId: "C_DURABLE_RELAY",
      slackThreadTs: "2121212121.000001",
    });
    await completeTask(task.id, "result that must survive restart");

    mockChatPostMessage.mockClear();
    await processPendingSlackRelays();

    expect(mockChatPostMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "C_DURABLE_RELAY",
        thread_ts: "2121212121.000001",
      }),
    );
    expect((await getPendingSlackRelayTasks()).map((pending) => pending.id)).not.toContain(task.id);
  });

  test("keeps the obligation pending when Slack rejects the send", async () => {
    const agent = await createAgent({ name: "DurableRelayRetry", isLead: true, status: "idle" });
    const task = await createTaskExtended("retry durable relay", {
      agentId: agent.id,
      source: "slack",
      slackChannelId: "C_DURABLE_RETRY",
      slackThreadTs: "2222222222.000010",
    });
    await completeTask(task.id, "retry me");

    mockChatPostMessage.mockRejectedValueOnce(new Error("temporary Slack failure"));
    await processPendingSlackRelays();
    expect((await getPendingSlackRelayTasks()).map((pending) => pending.id)).toContain(task.id);

    await processPendingSlackRelays();
    expect((await getPendingSlackRelayTasks()).map((pending) => pending.id)).not.toContain(task.id);
  });

  test("reuses persisted progress tracking after a restart", async () => {
    const agent = await createAgent({ name: "DurableRelayUpdate", isLead: true, status: "idle" });
    const task = await createTaskExtended("update durable relay", {
      agentId: agent.id,
      source: "slack",
      slackChannelId: "C_DURABLE_UPDATE",
      slackThreadTs: "2222222222.000020",
    });
    await setSlackMessageTracking(task.id, { slackProgressMessageTs: "2222222222.000021" });
    await completeTask(task.id, "update me after restart");

    mockChatUpdate.mockClear();
    mockChatPostMessage.mockClear();
    await processPendingSlackRelays();

    expect(mockChatUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "C_DURABLE_UPDATE",
        ts: "2222222222.000021",
      }),
    );
    expect(mockChatPostMessage).not.toHaveBeenCalled();
    expect((await getPendingSlackRelayTasks()).map((pending) => pending.id)).not.toContain(task.id);
  });

  test("reposts when persisted progress tracking points to a missing message", async () => {
    const agent = await createAgent({ name: "DurableRelayRepost", isLead: true, status: "idle" });
    const task = await createTaskExtended("repost durable relay", {
      agentId: agent.id,
      source: "slack",
      slackChannelId: "C_DURABLE_REPOST",
      slackThreadTs: "2222222222.000030",
    });
    await setSlackMessageTracking(task.id, {
      slackProgressMessageTs: "2222222222.000031",
    });
    await completeTask(task.id, "repost me after restart");

    mockChatUpdate.mockRejectedValueOnce({ data: { error: "message_not_found" } });
    mockChatPostMessage.mockClear();
    await processPendingSlackRelays();

    expect(mockChatPostMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "C_DURABLE_REPOST",
        thread_ts: "2222222222.000030",
      }),
    );
    const reloaded = await getTaskById(task.id);
    expect(reloaded?.slackProgressMessageTs).toBeUndefined();
    expect(reloaded?.slackTreeRootMessageTs).toBeUndefined();
    expect((await getPendingSlackRelayTasks()).map((pending) => pending.id)).not.toContain(task.id);
  });

  test("rehydrates a terminal root into its still-active shared tree", async () => {
    const agent = await createAgent({ name: "DurableRelayTree", isLead: true, status: "idle" });
    const terminal = await createTaskExtended("terminal shared root", {
      agentId: agent.id,
      source: "slack",
      slackChannelId: "C_DURABLE_TREE",
      slackThreadTs: "2222222222.000040",
    });
    const active = await createTaskExtended("active shared root", {
      agentId: agent.id,
      source: "slack",
      slackChannelId: "C_DURABLE_TREE",
      slackThreadTs: "2222222222.000040",
    });
    await startTask(terminal.id);
    await startTask(active.id);
    const sharedMessageTs = "2222222222.000041";
    await registerTreeMessage(terminal.id, "C_DURABLE_TREE", "2222222222.000040", sharedMessageTs);
    await registerTreeMessage(active.id, "C_DURABLE_TREE", "2222222222.000040", sharedMessageTs);
    await completeTask(terminal.id, "terminal result in shared tree");

    _getTreeMessages().clear();
    _getTaskToTree().clear();
    _getTaskMessages().clear();
    await startTaskWatcher(60000);
    stopTaskWatcher();

    expect(_getTaskToTree().get(terminal.id)).toBe(sharedMessageTs);
    expect(_getTaskToTree().get(active.id)).toBe(sharedMessageTs);
    mockChatUpdate.mockClear();
    await processPendingSlackRelays();
    expect(mockChatUpdate).not.toHaveBeenCalled();
    expect((await getPendingSlackRelayTasks()).map((pending) => pending.id)).toContain(terminal.id);
  });

  test("restores persisted tree ownership when a pending page reaches the consumer", async () => {
    const agent = await createAgent({ name: "DurableRelayLateTree", isLead: true, status: "idle" });
    const task = await createTaskExtended("late paged tree root", {
      agentId: agent.id,
      source: "slack",
      slackChannelId: "C_DURABLE_LATE_TREE",
      slackThreadTs: "2222222222.000050",
    });
    await startTask(task.id);
    const treeMessageTs = "2222222222.000051";
    await registerTreeMessage(task.id, "C_DURABLE_LATE_TREE", "2222222222.000050", treeMessageTs);
    await completeTask(task.id, "terminal result in a later page");

    _getTreeMessages().clear();
    _getTaskToTree().clear();
    _getTaskMessages().clear();
    mockChatUpdate.mockClear();
    await processPendingSlackRelays();

    expect(_getTaskToTree().get(task.id)).toBe(treeMessageTs);
    expect(mockChatUpdate).not.toHaveBeenCalled();
    expect((await getPendingSlackRelayTasks()).map((pending) => pending.id)).toContain(task.id);

    mockChatUpdate.mockRejectedValueOnce({ data: { error: "message_not_found" } });
    await processTreeMessages();
    expect(_getTaskToTree().has(task.id)).toBe(false);

    mockChatPostMessage.mockClear();
    await processPendingSlackRelays();
    expect(mockChatPostMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "C_DURABLE_LATE_TREE",
        thread_ts: "2222222222.000050",
      }),
    );
    expect((await getPendingSlackRelayTasks()).map((pending) => pending.id)).not.toContain(task.id);
  });
});

describe("processTreeMessages", () => {
  test("cleans up tree and settles persisted steering reactions", async () => {
    const agent = await createAgent({ name: "TerminalAgent", isLead: true, status: "idle" });
    const task = await createTaskExtended("terminal tree test", {
      agentId: agent.id,
      source: "slack",
      slackChannelId: "C_TERM1",
      slackThreadTs: "4040404040.000001",
      slackTriggerMessageTs: "4040404040.000003",
      slackUserId: "U_TERM1",
    });

    await startTask(task.id);
    await createLogEntry({
      eventType: "task_steering",
      taskId: task.id,
      newValue: "slack_reaction",
      metadata: { slackChannelId: "C_TERM1", slackMessageTs: "4040404040.000004" },
    });
    await completeTask(task.id, "All done");

    const messageTs = "4040404040.000002";
    await registerTreeMessage(task.id, "C_TERM1", "4040404040.000001", messageTs);

    // Clear rate limit state
    _getTreeLastUpdateTime().delete(messageTs);
    _getLastRenderedTree().delete(messageTs);
    mockReactionAdd.mockClear();
    mockReactionRemove.mockClear();

    await processTreeMessages();
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Tree should be cleaned up since it's fully terminal
    expect(_getTreeMessages().has(messageTs)).toBe(false);
    expect(_getTaskToTree().has(task.id)).toBe(false);
    expect(_getLastRenderedTree().has(messageTs)).toBe(false);
    expect(_getTreeLastUpdateTime().has(messageTs)).toBe(false);
    expect(mockReactionRemove).toHaveBeenCalledTimes(8);
    expect(mockReactionAdd).toHaveBeenCalledWith({
      channel: "C_TERM1",
      name: "white_check_mark",
      timestamp: "4040404040.000003",
    });
    expect(mockReactionAdd).toHaveBeenCalledWith({
      channel: "C_TERM1",
      name: "white_check_mark",
      timestamp: "4040404040.000004",
    });
  });

  test("posts truncated terminal output in full before cleaning up the tree", async () => {
    const agent = await createAgent({ name: "FullOutputAgent", isLead: true, status: "idle" });
    const task = await createTaskExtended("terminal full output test", {
      agentId: agent.id,
      source: "slack",
      slackChannelId: "C_FULL_OUTPUT",
      slackThreadTs: "4141414141.000001",
      slackUserId: "U_FULL_OUTPUT",
    });
    const finalMarker = "FINAL-OUTPUT-MARKER";
    const output = `### Findings\n\n${"Detailed result line. ".repeat(350)}${finalMarker}`;

    await startTask(task.id);
    await completeTask(task.id, output);

    const messageTs = "4141414141.000002";
    await registerTreeMessage(task.id, "C_FULL_OUTPUT", "4141414141.000001", messageTs);
    _getTreeLastUpdateTime().delete(messageTs);
    _getLastRenderedTree().delete(messageTs);
    mockChatPostMessage.mockClear();
    mockChatUpdate.mockClear();

    await processTreeMessages();

    expect(mockChatPostMessage).toHaveBeenCalledTimes(1);
    const reply = mockChatPostMessage.mock.calls[0]![0] as any;
    expect(reply.thread_ts).toBe("4141414141.000001");
    expect(reply.blocks.length).toBeGreaterThan(1);
    expect(
      reply.blocks.every((block: { text: { text: string } }) => block.text.text.length <= 2900),
    ).toBe(true);
    expect(
      reply.blocks.map((block: { text: { text: string } }) => block.text.text).join(""),
    ).toContain(finalMarker);
    expect((await getTaskById(task.id))!.slackReplySent).toBe(true);

    const treeUpdate = mockChatUpdate.mock.calls[0]![0] as any;
    expect(JSON.stringify(treeUpdate.blocks)).not.toContain("open task for full output");
    expect(JSON.stringify(treeUpdate.blocks)).not.toContain(finalMarker);
    expect(_getTreeMessages().has(messageTs)).toBe(false);
  });

  test("uses x when any task for the trigger failed", async () => {
    const lead = await createAgent({ name: "TermLead", isLead: true, status: "idle" });
    const worker = await createAgent({ name: "TermWorker", isLead: false, status: "idle" });

    const parent = await createTaskExtended("terminal parent", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: "C_TERM2",
      slackThreadTs: "5050505050.000001",
      slackTriggerMessageTs: "5050505050.000003",
      slackUserId: "U_TERM2",
    });

    const child = await createTaskExtended("terminal child", {
      agentId: worker.id,
      source: "slack",
      parentTaskId: parent.id,
      slackChannelId: "C_TERM2",
      slackThreadTs: "5050505050.000001",
      slackTriggerMessageTs: "5050505050.000003",
    });

    await startTask(parent.id);
    await startTask(child.id);
    await failTask(child.id, "Child failed");
    await completeTask(parent.id, "Parent done");

    const messageTs = "5050505050.000002";
    await registerTreeMessage(parent.id, "C_TERM2", "5050505050.000001", messageTs);

    _getTreeLastUpdateTime().delete(messageTs);
    _getLastRenderedTree().delete(messageTs);
    mockReactionAdd.mockClear();

    await processTreeMessages();
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Both parent and child should be cleaned up
    expect(_getTreeMessages().has(messageTs)).toBe(false);
    expect(_getTaskToTree().has(parent.id)).toBe(false);
    expect(_getTaskToTree().has(child.id)).toBe(false);
    expect(mockReactionAdd).toHaveBeenCalledWith({
      channel: "C_TERM2",
      name: "x",
      timestamp: "5050505050.000003",
    });
  });

  test("does NOT clean up tree when some tasks still active", async () => {
    const lead = await createAgent({ name: "ActiveLead", isLead: true, status: "idle" });
    const worker = await createAgent({ name: "ActiveWorker", isLead: false, status: "idle" });

    const parent = await createTaskExtended("active parent", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: "C_ACTIVE1",
      slackThreadTs: "6060606060.000001",
      slackUserId: "U_ACTIVE1",
    });

    const child = await createTaskExtended("active child", {
      agentId: worker.id,
      source: "slack",
      parentTaskId: parent.id,
    });

    await startTask(parent.id);
    await startTask(child.id);
    // Child completes but parent still in_progress
    await completeTask(child.id, "Child done");

    const messageTs = "6060606060.000002";
    await registerTreeMessage(parent.id, "C_ACTIVE1", "6060606060.000001", messageTs);

    _getTreeLastUpdateTime().delete(messageTs);
    _getLastRenderedTree().delete(messageTs);

    await processTreeMessages();

    // Tree should still be tracked (parent still active)
    expect(_getTreeMessages().has(messageTs)).toBe(true);
    expect(_getTaskToTree().has(parent.id)).toBe(true);
  });

  test("respects rate limiting", async () => {
    const agent = await createAgent({ name: "RateLimitAgent", isLead: true, status: "idle" });
    const task = await createTaskExtended("rate limit test", {
      agentId: agent.id,
      source: "slack",
      slackChannelId: "C_RATE1",
      slackThreadTs: "7070707070.000001",
      slackUserId: "U_RATE1",
    });

    await startTask(task.id);

    const messageTs = "7070707070.000002";
    await registerTreeMessage(task.id, "C_RATE1", "7070707070.000001", messageTs);

    // Clear state
    _getTreeLastUpdateTime().delete(messageTs);
    _getLastRenderedTree().delete(messageTs);

    // First call renders
    await processTreeMessages();
    const firstUpdateTime = _getTreeLastUpdateTime().get(messageTs);
    expect(firstUpdateTime).toBeDefined();

    // Second call immediately — should be rate limited (update time is very recent)
    // Force lastRenderedTree to be different so it's not a no-op for content reasons
    _getLastRenderedTree().delete(messageTs);

    await processTreeMessages();

    // Update time should not have changed (rate limited)
    const secondUpdateTime = _getTreeLastUpdateTime().get(messageTs);
    expect(secondUpdateTime).toBe(firstUpdateTime);
  });
});

describe("DM unification — postInitialDMTreeMessage", () => {
  test("posts a tree message for a DM task and returns messageTs", async () => {
    const agent = await createAgent({ name: "DMTreeAgent", isLead: false, status: "idle" });
    const task = await createTaskExtended("dm tree test", {
      agentId: agent.id,
      source: "slack",
      slackChannelId: "D_DM_TREE1",
      slackThreadTs: "1212121212.000001",
      slackUserId: "U_DM1",
    });

    await startTask(task.id);

    // Re-fetch the task to get in_progress status
    const { getTaskById } = await import("../be/db");
    const freshTask = (await getTaskById(task.id))!;

    const messageTs = await _postInitialDMTreeMessage(freshTask);
    expect(messageTs).toBe("mock.dm.tree.000001");

    // Verify chat.postMessage was called with the DM channel
    expect(mockChatPostMessage).toHaveBeenCalled();
    const lastCall = mockChatPostMessage.mock.calls[mockChatPostMessage.mock.calls.length - 1];
    expect((lastCall[0] as any).channel).toBe("D_DM_TREE1");
    expect((lastCall[0] as any).thread_ts).toBe("1212121212.000001");
    expect((lastCall[0] as any).blocks).toBeDefined();
    expect(lastCall[0]).toMatchObject({
      username: getAgentDisplayName(agent),
      icon_emoji: getAgentEmoji(agent),
    });
  });
});

describe("DM unification — tree messages in DMs", () => {
  test("DM tree updates work via processTreeMessages (chat.update)", async () => {
    const agent = await createAgent({ name: "DMUpdateAgent", isLead: true, status: "idle" });
    const task = await createTaskExtended("dm tree update test", {
      agentId: agent.id,
      source: "slack",
      slackChannelId: "D_DM_UPD1",
      slackThreadTs: "1515151515.000001",
      slackUserId: "U_DM_UPD1",
    });

    await startTask(task.id);

    const messageTs = "1515151515.000002";
    await registerTreeMessage(task.id, "D_DM_UPD1", "1515151515.000001", messageTs);

    // Clear rate limit and rendered state
    _getTreeLastUpdateTime().delete(messageTs);
    _getLastRenderedTree().delete(messageTs);

    // Reset mock call counts
    mockChatUpdate.mockClear();
    mockSetStatus.mockClear();

    await processTreeMessages();

    // chat.update should have been called (tree rendering)
    expect(mockChatUpdate).toHaveBeenCalled();

    // Rendered state should be recorded
    const lastRendered = _getLastRenderedTree().get(messageTs);
    expect(lastRendered).toBeDefined();
    expect(lastRendered!.length).toBeGreaterThan(0);
  });

  test("assistant status is cleared when DM tree is fully terminal", async () => {
    const agent = await createAgent({ name: "DMTermAgent", isLead: true, status: "idle" });
    const task = await createTaskExtended("dm terminal test", {
      agentId: agent.id,
      source: "slack",
      slackChannelId: "D_DM_TERM1",
      slackThreadTs: "1717171717.000001",
      slackUserId: "U_DM_TERM1",
    });

    await startTask(task.id);
    await completeTask(task.id, "Done in DM");

    const messageTs = "1717171717.000002";
    await registerTreeMessage(task.id, "D_DM_TERM1", "1717171717.000001", messageTs);

    _getTreeLastUpdateTime().delete(messageTs);
    _getLastRenderedTree().delete(messageTs);

    mockSetStatus.mockClear();

    await processTreeMessages();

    // Wait a tick for the fire-and-forget setAssistantStatus to complete
    await new Promise((resolve) => setTimeout(resolve, 50));

    // setAssistantStatus should have been called with empty status (clearing indicator)
    expect(mockSetStatus).toHaveBeenCalled();
    const statusCall = mockSetStatus.mock.calls[mockSetStatus.mock.calls.length - 1];
    expect((statusCall[0] as any).channel_id).toBe("D_DM_TERM1");
    expect((statusCall[0] as any).status).toBe("");
  });
});
