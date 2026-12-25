import { findContinuationTask } from "../be/ask-pause";
import {
  getAgentById,
  getChildTasks,
  getInProgressSlackTasks,
  getPendingSlackRelayTasks,
  getSteeringMessagesForTask,
  getTaskById,
  markFinalizedSlackRelaysDelivered,
  markSlackRelayAttempted,
  markSlackRelayDelivered,
  setSlackMessageTracking,
} from "../be/db";
import { bindLoopPath } from "../be/event-loop-lag";
import { runDetached } from "../otel";
import { type AgentTask, isPausedOnQuestion } from "../types";
import { finalizeTerminalSlackReactions } from "./ack";
import { getSlackApp } from "./app";
import type { TreeNode } from "./blocks";
import { buildTreeBlocks, formatDuration } from "./blocks";
import {
  isSlackRenderV2Enabled,
  processSlackRenderV2,
  startSlackRenderV2Events,
  stopSlackRenderV2Events,
} from "./render-v2";
import {
  getAgentDisplayName,
  getAgentSlackIcon,
  sendInlineTaskOutput,
  sendProgressUpdate,
  sendTaskResponse,
  shouldPostInlineCompletionOutput,
  updateProgressInPlace,
  updateToFinal,
  updateTreeMessage,
} from "./responses";
import { startSessionReplyMirror, stopSessionReplyMirror } from "./session-mirror";
import { getSlackOutputAttachments } from "./task-attachments";
import { slackTaskOutput } from "./task-output";

let watcherInterval: ReturnType<typeof setInterval> | null = null;
let isProcessing = false;
// Bumped by stopTaskWatcher(). A start that sees a new epoch after its
// hydration awaits was abandoned (watchdog restart timeout or shutdown) and
// must not install a timer.
let watcherEpoch = 0;

// Track notified completion tasks (taskId -> timestamp)
const notifiedCompletions = new Map<string, number>();

// Track sent progress messages (taskId -> last progress text)
const sentProgress = new Map<string, string>();

// Track in-flight sends to prevent race conditions
const pendingSends = new Set<string>();

// Track last send time per task to throttle (taskId -> timestamp)
const lastSendTime = new Map<string, number>();
const MIN_SEND_INTERVAL = 1000; // Don't send for same task within 1 second

// --- Tree-aware tracking (Phase 4) ---

// Per-round tree state (one tree message per user interaction round)
interface TreeMessageState {
  channelId: string;
  threadTs: string;
  messageTs: string;
  rootTaskIds: Set<string>; // Tasks directly assigned from this round
}

// messageTs → tree state
const treeMessages = new Map<string, TreeMessageState>();

// taskId → messageTs (reverse lookup — includes both root and discovered children)
const taskToTree = new Map<string, string>();

// Legacy flat map kept for backward compatibility.
// Used by flat processing for tasks NOT tracked in a tree (e.g. non-tree tasks, server restarts).
const taskMessages = new Map<string, { channelId: string; threadTs: string; messageTs: string }>();

/**
 * Register a task in a tree message (called by handlers.ts after posting assignment).
 * Creates or extends a tree for the given Slack message, and also populates the
 * legacy taskMessages map so that the existing flat watcher processing still works.
 */
export async function registerTreeMessage(
  taskId: string,
  channelId: string,
  threadTs: string,
  messageTs: string,
): Promise<void> {
  let tree = treeMessages.get(messageTs);
  if (!tree) {
    tree = { channelId, threadTs, messageTs, rootTaskIds: new Set() };
    treeMessages.set(messageTs, tree);
  }
  tree.rootTaskIds.add(taskId);
  taskToTree.set(taskId, messageTs);

  // Also register in legacy flat map so existing watcher processing still works
  taskMessages.set(taskId, { channelId, threadTs, messageTs });

  try {
    await setSlackMessageTracking(taskId, {
      slackProgressMessageTs: messageTs,
      slackTreeRootMessageTs: messageTs,
    });
  } catch (error) {
    console.error(`[Slack] Failed to persist message tracking for task ${taskId}:`, error);
  }

  console.log(`[Slack] Registered task ${taskId.slice(0, 8)} in tree message ${messageTs}`);
}

// Backward-compatible alias — handlers.ts imports registerTaskMessage
export const registerTaskMessage = registerTreeMessage;

async function isUnanswered(task: AgentTask): Promise<boolean> {
  return isPausedOnQuestion(task) && !(await findContinuationTask(task.id));
}

/**
 * Build TreeNode[] for a tree's root tasks and their children.
 * Used by the tree rendering loop (Phase 5) to construct the data for buildTreeBlocks().
 */
export async function buildTreeNodes(tree: TreeMessageState): Promise<TreeNode[]> {
  const nodes: TreeNode[] = [];

  for (const rootTaskId of tree.rootTaskIds) {
    const task = await getTaskById(rootTaskId);
    if (!task) {
      console.log(`[Slack] Tree root task ${rootTaskId.slice(0, 8)} not found, skipping`);
      continue;
    }

    const agent = task.agentId ? await getAgentById(task.agentId) : null;
    const agentName = agent?.name ?? "Unknown";

    // Compute duration for completed/failed tasks
    let duration: string | undefined;
    if (task.finishedAt && task.createdAt) {
      duration = formatDuration(new Date(task.createdAt), new Date(task.finishedAt));
    }

    // Discover all descendants (children + grandchildren) and flatten as children of root
    const childNodes: TreeNode[] = [];
    const taskQueue = [rootTaskId];
    const seen = new Set<string>([rootTaskId]);

    while (taskQueue.length > 0) {
      const parentId = taskQueue.shift()!;
      const childTasks = await getChildTasks(parentId);

      for (const child of childTasks) {
        if (seen.has(child.id)) continue;
        seen.add(child.id);

        // Register discovered descendants in taskToTree so they're skipped in flat processing
        if (!taskToTree.has(child.id)) {
          taskToTree.set(child.id, tree.messageTs);
          console.log(
            `[Slack] Discovered descendant task ${child.id.slice(0, 8)} under root ${rootTaskId.slice(0, 8)}`,
          );
        }

        const childAgent = child.agentId ? await getAgentById(child.agentId) : null;
        const childAgentName = childAgent?.name ?? "Unknown";

        let childDuration: string | undefined;
        if (child.finishedAt && child.createdAt) {
          childDuration = formatDuration(new Date(child.createdAt), new Date(child.finishedAt));
        }

        // Only completed nodes get attachments — that's the only path
        // `buildTreeBlocks` renders them, and the lookup is one query per
        // completed task per tree render. Skipping non-completed avoids
        // hot-path queries for every in-progress poll tick.
        const childAttachments =
          child.status === "completed" ? await getSlackOutputAttachments(child.id) : undefined;
        const childSteered = (await getSteeringMessagesForTask(child.id)).length > 0;

        childNodes.push({
          taskId: child.id,
          agentName: childAgentName,
          status: child.status,
          progress: child.progress ?? undefined,
          duration: childDuration,
          slackReplySent: child.slackReplySent,
          output: await slackTaskOutput(child),
          failureReason: child.failureReason ?? undefined,
          attachments: childAttachments,
          steered: childSteered,
          awaitingPerson: await isUnanswered(child),
          children: [],
        });

        // Queue this child to discover its children (grandchildren of root)
        taskQueue.push(child.id);
      }
    }

    const rootAttachments =
      task.status === "completed" ? await getSlackOutputAttachments(task.id) : undefined;
    const rootSteered = (await getSteeringMessagesForTask(task.id)).length > 0;

    nodes.push({
      taskId: task.id,
      agentName,
      status: task.status,
      progress: task.progress ?? undefined,
      duration,
      slackReplySent: task.slackReplySent,
      output: await slackTaskOutput(task),
      failureReason: task.failureReason ?? undefined,
      attachments: rootAttachments,
      steered: rootSteered,
      awaitingPerson: await isUnanswered(task),
      children: childNodes,
    });
  }

  return nodes;
}

// --- Tree rendering state ---

// messageTs → last serialized tree output (for no-op detection)
const lastRenderedTree = new Map<string, string>();

// messageTs → last update timestamp (for rate limiting)
const treeLastUpdateTime = new Map<string, number>();

// Expose tree data structures for testing
export function _getTreeMessages(): Map<string, TreeMessageState> {
  return treeMessages;
}
export function _getTaskToTree(): Map<string, string> {
  return taskToTree;
}
export function _getTaskMessages(): Map<
  string,
  { channelId: string; threadTs: string; messageTs: string }
> {
  return taskMessages;
}
export function _getLastRenderedTree(): Map<string, string> {
  return lastRenderedTree;
}
export function _getTreeLastUpdateTime(): Map<string, number> {
  return treeLastUpdateTime;
}
export function _isTaskWatcherRunning(): boolean {
  return watcherInterval !== null;
}

// Expose DM helpers for testing
export const _isDMChannel = isDMChannel;
export const _postInitialDMTreeMessage = postInitialDMTreeMessage;

/**
 * Check if ALL tasks in a tree are terminal (completed/failed/cancelled).
 */
function isTreeFullyTerminal(nodes: TreeNode[]): boolean {
  for (const node of nodes) {
    for (const n of [node, ...node.children]) {
      if (n.status === "pending" || n.status === "in_progress" || n.awaitingPerson) return false;
    }
  }
  return true;
}

/**
 * Clean up tracking for a completed tree.
 * Removes tree from treeMessages, removes all task IDs from taskToTree,
 * adds root task IDs to notifiedCompletions, and cleans up rendering state.
 */
async function cleanupCompletedTree(
  messageTs: string,
  _tree: TreeMessageState,
  nodes: TreeNode[],
): Promise<void> {
  const now = Date.now();

  // Collect all task IDs in this tree (roots + children)
  const allTaskIds: string[] = [];
  for (const node of nodes) {
    allTaskIds.push(node.taskId);
    for (const child of node.children) {
      allTaskIds.push(child.taskId);
    }
  }

  await finalizeTerminalSlackReactions(
    (await Promise.all(allTaskIds.map((taskId) => getTaskById(taskId)))).filter(
      (task): task is AgentTask => !!task,
    ),
  );

  await Promise.all(allTaskIds.map((taskId) => markSlackRelayDelivered(taskId)));

  // Add all to notifiedCompletions so flat processing doesn't re-process
  for (const taskId of allTaskIds) {
    notifiedCompletions.set(taskId, now);
  }

  // Remove from tree tracking
  for (const taskId of allTaskIds) {
    taskToTree.delete(taskId);
    taskMessages.delete(taskId);
    sentProgress.delete(taskId);
  }

  treeMessages.delete(messageTs);
  lastRenderedTree.delete(messageTs);
  treeLastUpdateTime.delete(messageTs);

  console.log(`[Slack] Tree ${messageTs} fully terminal, cleaned up ${allTaskIds.length} task(s)`);
}

/**
 * Process all active tree messages: re-render and update via chat.update.
 * Called from the main polling interval.
 */
export async function processTreeMessages(): Promise<void> {
  const now = Date.now();

  for (const [messageTs, tree] of treeMessages) {
    // Rate limit: don't update the same tree more than once per MIN_SEND_INTERVAL
    const lastUpdate = treeLastUpdateTime.get(messageTs);
    if (lastUpdate && now - lastUpdate < MIN_SEND_INTERVAL) continue;

    let nodes: TreeNode[];
    try {
      nodes = await buildTreeNodes(tree);
    } catch (error) {
      console.error(`[Slack] Tree render failed for ${messageTs}, skipping:`, error);
      continue;
    }

    if (nodes.length === 0) continue;

    // Check if tree is fully terminal — do one final render then clean up
    const fullyTerminal = isTreeFullyTerminal(nodes);

    // Deliver any output that the compact tree would truncate before the tree
    // is finalized and removed from tracking. Previously cleanup marked these
    // tasks notified first, so the completion loop below never posted them.
    let outputDeliverySucceeded = true;
    for (const node of nodes.flatMap((root) => [root, ...root.children])) {
      const task = await getTaskById(node.taskId);
      if (!task || !(await shouldPostInlineCompletionOutput(task))) continue;

      const sent = await sendInlineTaskOutput(task);
      if (sent) {
        node.slackReplySent = true;
        notifiedCompletions.set(task.id, now);
        console.log(`[Slack] Sent full output for tree-tracked completion ${task.id.slice(0, 8)}`);
      } else {
        outputDeliverySucceeded = false;
      }
    }

    // Build blocks
    let blocks: unknown[];
    try {
      blocks = buildTreeBlocks(nodes);
    } catch (error) {
      console.error(`[Slack] Tree render failed, falling back to flat message:`, error);
      continue;
    }

    // Serialize for no-op detection
    const serialized = JSON.stringify(blocks);
    const lastSerialized = lastRenderedTree.get(messageTs);
    if (serialized === lastSerialized) {
      // No changes — skip update
      if (fullyTerminal && outputDeliverySucceeded) {
        // Even though nothing changed visually, clean up if terminal
        await cleanupCompletedTree(messageTs, tree, nodes);
      }
      continue;
    }

    // Build fallback text
    const rootNames = nodes.map((n) => `${n.agentName}`).join(", ");
    const fallbackText = fullyTerminal
      ? `Tasks completed: ${rootNames}`
      : `Tasks in progress: ${rootNames}`;

    // Update the Slack message
    const result = await updateTreeMessage(tree.channelId, messageTs, blocks, fallbackText);
    const success = result === "ok";
    if (success) {
      lastRenderedTree.set(messageTs, serialized);
      treeLastUpdateTime.set(messageTs, now);
      console.log(
        `[Slack] Updated tree message ${messageTs} (${nodes.length} root(s), terminal=${fullyTerminal})`,
      );
    } else if (result === "not_found") {
      const taskIds = Array.from(tree.rootTaskIds);
      for (const taskId of taskIds) {
        taskToTree.delete(taskId);
        taskMessages.delete(taskId);
        notifiedCompletions.delete(taskId);
        lastSendTime.delete(`completion:${taskId}`);
        try {
          await setSlackMessageTracking(taskId, {
            slackProgressMessageTs: null,
            slackTreeRootMessageTs: null,
          });
        } catch (error) {
          console.error(`[Slack] Failed to clear stale message tracking for ${taskId}:`, error);
        }
      }
      treeMessages.delete(messageTs);
      lastRenderedTree.delete(messageTs);
      treeLastUpdateTime.delete(messageTs);
      console.warn(
        `[Slack] Dropped stale tree ${messageTs} (${taskIds.length} task(s)); will repost on next tick`,
      );
      continue;
    }

    // DM channels: set assistant status in parallel for typing indicator UX
    if (isDMChannel(tree.channelId) && !fullyTerminal) {
      // Find the first in-progress node to use its progress text
      const activeNode =
        nodes.find((n) => n.status === "in_progress") ??
        nodes.flatMap((n) => n.children).find((c) => c.status === "in_progress");
      const statusText = activeNode?.progress || "Processing your request...";
      setAssistantStatus(tree.channelId, tree.threadTs, statusText).catch((error) =>
        console.error(`[Slack] Failed to set DM assistant status for tree ${messageTs}:`, error),
      );
    }

    // Clear assistant status when DM tree is fully terminal
    if (isDMChannel(tree.channelId) && fullyTerminal) {
      setAssistantStatus(tree.channelId, tree.threadTs, "").catch((error) =>
        console.error(`[Slack] Failed to clear DM assistant status for tree ${messageTs}:`, error),
      );
    }

    // Clean up fully terminal trees after final render
    if (fullyTerminal && success && outputDeliverySucceeded) {
      await cleanupCompletedTree(messageTs, tree, nodes);
    }
  }
}

/**
 * Check if a channel is a DM (assistant thread). DM channels start with "D".
 */
function isDMChannel(channelId: string): boolean {
  return channelId.startsWith("D");
}

/**
 * Set the assistant thread status (typing indicator) for DM channels.
 */
async function setAssistantStatus(channelId: string, threadTs: string, status: string) {
  const app = getSlackApp();
  if (!app) return;

  try {
    await app.client.assistant.threads.setStatus({
      channel_id: channelId,
      thread_ts: threadTs,
      status,
    });
  } catch (error) {
    console.error(`[Slack] Failed to set assistant status:`, error);
  }
}

/**
 * Post an initial tree message for a DM task that is in_progress but not yet
 * tracked in a tree. Returns the messageTs of the posted message, or undefined
 * if posting failed.
 */
async function postInitialDMTreeMessage(task: AgentTask): Promise<string | undefined> {
  const app = getSlackApp();
  if (!app || !task.slackChannelId || !task.slackThreadTs || !task.agentId) return undefined;

  const agent = await getAgentById(task.agentId);
  if (!agent) return undefined;

  // Build an initial tree with this single task
  const initialNode: TreeNode = {
    taskId: task.id,
    agentName: agent.name,
    status: task.status,
    progress: task.progress ?? undefined,
    children: [],
  };

  let blocks: unknown[];
  try {
    blocks = buildTreeBlocks([initialNode]);
  } catch (error) {
    console.error(`[Slack] Failed to build initial DM tree blocks:`, error);
    return undefined;
  }

  const fallbackText = `Task in progress: ${agent.name}`;

  try {
    const result = await app.client.chat.postMessage({
      channel: task.slackChannelId,
      thread_ts: task.slackThreadTs,
      text: fallbackText,
      unfurl_links: false,
      unfurl_media: false,
      username: getAgentDisplayName(agent),
      ...getAgentSlackIcon(agent),
      // biome-ignore lint/suspicious/noExplicitAny: Block Kit objects
      blocks: blocks as any,
    });

    if (result.ts) {
      console.log(
        `[Slack] Posted initial DM tree message for task ${task.id.slice(0, 8)} (messageTs=${result.ts})`,
      );
      return result.ts;
    }
  } catch (error) {
    console.error(`[Slack] Failed to post initial DM tree message:`, error);
  }

  return undefined;
}

/**
 * Deliver every pending terminal Slack relay and durably acknowledge only
 * successful sends. Exported so restart/retry behavior can be tested without
 * waiting for the watcher's interval.
 */
export async function processPendingSlackRelays(now = Date.now()): Promise<void> {
  for (const task of await getPendingSlackRelayTasks()) {
    const completionKey = `completion:${task.id}`;

    if (notifiedCompletions.has(task.id) || pendingSends.has(completionKey)) continue;
    const lastSent = lastSendTime.get(completionKey);
    if (lastSent && now - lastSent < MIN_SEND_INTERVAL) continue;

    try {
      // Record every claimed delivery, including tree-owned ones, so a
      // permanently failing row cannot occupy the bounded pending window.
      await markSlackRelayAttempted(task.id);
    } catch (error) {
      console.error(`[Slack] Failed to claim pending completion:`, error);
      continue;
    }

    // Pending delivery is paged, so a terminal tree root may not have been in
    // the startup hydration batch. Reassert persisted tree ownership whenever
    // the row reaches the consumer; never treat a shared tree message as a
    // task-owned flat progress message.
    if (
      !taskToTree.has(task.id) &&
      task.slackTreeRootMessageTs &&
      task.slackChannelId &&
      task.slackThreadTs
    ) {
      await registerTreeMessage(
        task.id,
        task.slackChannelId,
        task.slackThreadTs,
        task.slackTreeRootMessageTs,
      );
    }

    // A tracked tree owns the compact terminal render. Long output is posted
    // separately; cleanupCompletedTree acknowledges the durable obligation
    // after the final tree update succeeds.
    if (taskToTree.has(task.id)) {
      if (!(await shouldPostInlineCompletionOutput(task))) {
        notifiedCompletions.set(task.id, now);
        continue;
      }

      pendingSends.add(completionKey);
      notifiedCompletions.set(task.id, now);
      lastSendTime.set(completionKey, now);
      try {
        const sent = await sendInlineTaskOutput(task);
        if (!sent) throw new Error("sendInlineTaskOutput returned false");
        console.log(
          `[Slack] Sent inline output for tree-tracked completion ${task.id.slice(0, 8)}`,
        );
      } catch (error) {
        notifiedCompletions.delete(task.id);
        lastSendTime.delete(completionKey);
        console.error(`[Slack] Failed to send tree-tracked completion:`, error);
      } finally {
        pendingSends.delete(completionKey);
      }
      continue;
    }

    pendingSends.add(completionKey);
    notifiedCompletions.set(task.id, now);
    lastSendTime.set(completionKey, now);
    try {
      const trackedMessageTs = taskMessages.get(task.id)?.messageTs ?? task.slackProgressMessageTs;
      let sent: boolean;
      if (trackedMessageTs) {
        // Persisted progress tracking makes retries idempotent across process
        // restarts: update the same Slack message instead of posting another.
        const result = await updateToFinal(task, trackedMessageTs);
        if (result === "not_found") {
          taskMessages.delete(task.id);
          await setSlackMessageTracking(task.id, {
            slackProgressMessageTs: null,
            slackTreeRootMessageTs: null,
          });
          sent = await sendTaskResponse(task);
        } else {
          sent = result === "ok";
          if (sent) taskMessages.delete(task.id);
        }
      } else {
        sent = await sendTaskResponse(task);
      }
      if (!sent) throw new Error("Slack did not accept the terminal task response");
      await markSlackRelayDelivered(task.id);
      sentProgress.delete(task.id);
      await finalizeTerminalSlackReactions([task]);
      console.log(`[Slack] Sent ${task.status} response for task ${task.id.slice(0, 8)}`);
    } catch (error) {
      notifiedCompletions.delete(task.id);
      lastSendTime.delete(completionKey);
      console.error(`[Slack] Failed to send completion:`, error);
    } finally {
      pendingSends.delete(completionKey);
    }
  }
}

const DEFAULT_SLACK_TASK_WATCHER_INTERVAL_MS = 10_000;

/**
 * Under render v2 the full reconcile runs on every Nth tick. Task events render
 * their own thread, so the reconcile is only the safety net; running it every
 * 10 s cost about 20 statements per pass, about a third of the background DB load.
 * shortcut: fixed multiple, not configurable; add a knob if a deployment needs
 * faster recovery of missed events.
 */
const SLACK_RENDER_RECONCILE_EVERY_TICKS = 3;

/** True on the first tick and then once per SLACK_RENDER_RECONCILE_EVERY_TICKS ticks. */
function shouldReconcileSlackRender(tickCount: number): boolean {
  return tickCount % SLACK_RENDER_RECONCILE_EVERY_TICKS === 0;
}

/**
 * Watcher tick from SLACK_TASK_WATCHER_INTERVAL_MS (milliseconds), else 10 s.
 * Under render v2 every third tick is the full reconcile; task events render
 * their own thread in between, so the reconcile is the safety net, not the cadence.
 */
function slackTaskWatcherIntervalMs(): number {
  const raw = process.env.SLACK_TASK_WATCHER_INTERVAL_MS?.trim();
  const parsed = raw ? Number(raw) : Number.NaN;
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_SLACK_TASK_WATCHER_INTERVAL_MS;
}

/**
 * Start watching for Slack task updates and sending responses.
 */
export async function startTaskWatcher(intervalMs = slackTaskWatcherIntervalMs()): Promise<void> {
  if (watcherInterval) {
    console.log("[Slack] Task watcher already running");
    return;
  }

  const epoch = watcherEpoch;
  let hydratedTrees = 0;
  let hydratedFlat = 0;
  const hydrationTasks = new Map<string, AgentTask>();
  const inProgress = await getInProgressSlackTasks();
  const pendingRelays = await getPendingSlackRelayTasks();
  // Abandoned while it hydrated (stopped, or overtaken by another start).
  if (epoch !== watcherEpoch || watcherInterval) return;
  for (const task of [...inProgress, ...pendingRelays]) {
    hydrationTasks.set(task.id, task);
  }
  for (const task of hydrationTasks.values()) {
    if (!task.slackChannelId || !task.slackThreadTs) continue;

    const treeTs = task.slackTreeRootMessageTs;
    const progressTs = task.slackProgressMessageTs;

    if (treeTs) {
      let tree = treeMessages.get(treeTs);
      if (!tree) {
        tree = {
          channelId: task.slackChannelId,
          threadTs: task.slackThreadTs,
          messageTs: treeTs,
          rootTaskIds: new Set(),
        };
        treeMessages.set(treeTs, tree);
      }
      tree.rootTaskIds.add(task.id);
      taskToTree.set(task.id, treeTs);
      taskMessages.set(task.id, {
        channelId: task.slackChannelId,
        threadTs: task.slackThreadTs,
        messageTs: treeTs,
      });
      if (task.progress) sentProgress.set(task.id, task.progress);
      hydratedTrees++;
    } else if (progressTs) {
      taskMessages.set(task.id, {
        channelId: task.slackChannelId,
        threadTs: task.slackThreadTs,
        messageTs: progressTs,
      });
      if (task.progress) sentProgress.set(task.id, task.progress);
      hydratedFlat++;
    }
  }
  if (hydratedTrees > 0 || hydratedFlat > 0) {
    console.log(
      `[Slack] Hydrated ${hydratedTrees} tree task(s) and ${hydratedFlat} flat task(s) from DB`,
    );
  }

  startSlackRenderV2Events();
  startSessionReplyMirror();
  let tickCount = 0;
  const watcherTick = async () => {
    // Prevent overlapping processing cycles
    if (isProcessing || !getSlackApp()) return;
    isProcessing = true;

    try {
      if (isSlackRenderV2Enabled()) {
        if (shouldReconcileSlackRender(tickCount++)) await processSlackRenderV2();
        await markFinalizedSlackRelaysDelivered();
        return;
      }

      // Process tree messages first (renders all tracked trees via chat.update)
      await processTreeMessages();

      // Check for progress updates on in-progress tasks
      const inProgressTasks = await getInProgressSlackTasks();
      const now = Date.now();
      for (const task of inProgressTasks) {
        // Late-register descendant tasks into their ancestor's tree (walk up parent chain)
        if (!taskToTree.has(task.id) && task.parentTaskId) {
          let ancestorId: string | undefined = task.parentTaskId;
          while (ancestorId) {
            const treeMs = taskToTree.get(ancestorId);
            if (treeMs) {
              taskToTree.set(task.id, treeMs);
              console.log(
                `[Slack] Late-registered in-progress descendant ${task.id.slice(0, 8)} into ancestor tree`,
              );
              break;
            }
            const ancestor = await getTaskById(ancestorId);
            ancestorId = ancestor?.parentTaskId ?? undefined;
          }
        }

        // Skip tasks tracked in a tree — they're rendered by processTreeMessages()
        if (taskToTree.has(task.id)) continue;
        const progressKey = `progress:${task.id}`;

        // Skip if already sending or sent recently (throttle)
        if (pendingSends.has(progressKey)) continue;
        const lastSent = lastSendTime.get(progressKey);
        if (lastSent && now - lastSent < MIN_SEND_INTERVAL) continue;

        const isDM = task.slackChannelId && isDMChannel(task.slackChannelId);

        // DM tasks: post initial tree message if not yet tracked, and set assistant status in parallel
        if (isDM && task.slackChannelId && task.slackThreadTs && !taskToTree.has(task.id)) {
          pendingSends.add(progressKey);
          lastSendTime.set(progressKey, now);
          try {
            // Post initial tree message and register it
            const dmMessageTs = await postInitialDMTreeMessage(task);
            if (dmMessageTs) {
              await registerTreeMessage(
                task.id,
                task.slackChannelId,
                task.slackThreadTs,
                dmMessageTs,
              );
              console.log(
                `[Slack] DM task ${task.id.slice(0, 8)} registered in tree, will be updated by processTreeMessages()`,
              );
            }
            // Set assistant status in parallel for typing indicator UX
            const progressText = task.progress || "Processing your request...";
            await setAssistantStatus(task.slackChannelId, task.slackThreadTs, progressText);
            sentProgress.set(task.id, progressText);
            console.log(`[Slack] Set assistant status for DM task ${task.id.slice(0, 8)}`);
          } catch (error) {
            lastSendTime.delete(progressKey);
            console.error(`[Slack] Failed to initialize DM tree message:`, error);
          } finally {
            pendingSends.delete(progressKey);
          }
          continue;
        }

        // Channel thread: use chat.update on the evolving message
        const tracked = taskMessages.get(task.id);

        // If we have a tracked message but haven't sent any progress yet,
        // update assignment message to "In Progress" state immediately
        if (tracked && !sentProgress.has(task.id) && !task.progress) {
          pendingSends.add(progressKey);
          sentProgress.set(task.id, "__in_progress__");
          lastSendTime.set(progressKey, now);
          try {
            const result = await updateProgressInPlace(task, "Starting...", tracked.messageTs);
            if (result === "not_found") {
              taskMessages.delete(task.id);
              sentProgress.delete(task.id);
              await setSlackMessageTracking(task.id, {
                slackProgressMessageTs: null,
                slackTreeRootMessageTs: null,
              });
            } else if (result === "ok") {
              console.log(`[Slack] Updated to in-progress for task ${task.id.slice(0, 8)}`);
            } else {
              sentProgress.delete(task.id);
              lastSendTime.delete(progressKey);
            }
          } catch (error) {
            sentProgress.delete(task.id);
            lastSendTime.delete(progressKey);
            console.error(`[Slack] Failed to update to in-progress:`, error);
          } finally {
            pendingSends.delete(progressKey);
          }
          continue;
        }

        const lastSentProgress = sentProgress.get(task.id);
        // Only send if progress exists and is different from last sent
        if (task.progress && task.progress !== lastSentProgress) {
          // Mark as pending and sent BEFORE sending
          pendingSends.add(progressKey);
          sentProgress.set(task.id, task.progress);
          lastSendTime.set(progressKey, now);
          try {
            let postedTs: string | undefined;
            if (tracked) {
              // Update the existing message in-place via chat.update
              const result = await updateProgressInPlace(task, task.progress, tracked.messageTs);
              if (result === "ok") {
                console.log(`[Slack] Updated progress in-place for task ${task.id.slice(0, 8)}`);
              } else if (result === "not_found") {
                taskMessages.delete(task.id);
                postedTs = await sendProgressUpdate(task, task.progress);
                if (postedTs && task.slackChannelId && task.slackThreadTs) {
                  taskMessages.set(task.id, {
                    channelId: task.slackChannelId,
                    threadTs: task.slackThreadTs,
                    messageTs: postedTs,
                  });
                }
              } else {
                sentProgress.delete(task.id);
                lastSendTime.delete(progressKey);
              }
            } else {
              // No tracked message (e.g., multi-task assignment or server restart)
              // Post a new progress message and track its ts
              postedTs = await sendProgressUpdate(task, task.progress);
              if (postedTs && task.slackChannelId && task.slackThreadTs) {
                taskMessages.set(task.id, {
                  channelId: task.slackChannelId,
                  threadTs: task.slackThreadTs,
                  messageTs: postedTs,
                });
              }
              console.log(`[Slack] Sent initial progress for task ${task.id.slice(0, 8)}`);
            }
            if (postedTs) {
              await setSlackMessageTracking(task.id, { slackProgressMessageTs: postedTs });
            }
          } catch (error) {
            // If send fails, clear markers so we can retry
            sentProgress.delete(task.id);
            lastSendTime.delete(progressKey);
            console.error(`[Slack] Failed to send progress:`, error);
          } finally {
            pendingSends.delete(progressKey);
          }
        }
      }

      await processPendingSlackRelays(now);
    } finally {
      isProcessing = false;
    }
  };
  // Name the entry point for the event-loop stall line.
  // Detached: the watcher can be started from a request (an integrations reload).
  watcherInterval = runDetached(() =>
    setInterval(bindLoopPath("slack.watcher.tick", watcherTick), intervalMs),
  );

  console.log(`[Slack] Task watcher started (interval: ${intervalMs}ms)`);
}

export function stopTaskWatcher(): void {
  // Fence any start still hydrating, even when no timer is installed yet.
  watcherEpoch += 1;
  if (watcherInterval) {
    clearInterval(watcherInterval);
    watcherInterval = null;
    isProcessing = false;
    stopSlackRenderV2Events();
    stopSessionReplyMirror();
    console.log("[Slack] Task watcher stopped");
  }
}
