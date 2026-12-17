import { getLeadAgent, getTaskById } from "../be/db";
import {
  getTaskUiSpec,
  releaseTaskUiActionRun,
  reserveTaskUiActionRun,
  setTaskUiActionResult,
  type TaskUiActionSurface,
} from "../be/task-ui-spec";
import { slackContextKey } from "../tasks/context-key";
import { createTaskWithSiblingAwareness } from "../tasks/sibling-awareness";
import { isEnvFlagEnabled } from "../utils/env-flag";
import type { TaskUiSpec } from "../utils/task-ui-spec";
import { runTaskUiScriptAction } from "./script-actions";

export type TaskUiActionResult =
  | { status: "started"; taskId: string }
  | { status: "refreshed"; uiSpec: TaskUiSpec }
  | { status: "running" | "rate_limited"; retryAfterSec: number }
  | { status: "script_failed" | "invalid_output"; error: string }
  | {
      status:
        | "already_done"
        | "disabled"
        | "unknown_action"
        | "forbidden"
        | "not_allowlisted"
        | "script_changed";
    };

/**
 * The reply to the clicker, or `null` when the click needs none.
 * `cardEditedInPlace`: the surface replaced the card itself after a refresh.
 */
export function taskUiActionReply(
  result: TaskUiActionResult,
  cardEditedInPlace: boolean,
): string | null {
  switch (result.status) {
    case "started":
      return null;
    case "refreshed":
      return cardEditedInPlace ? null : "Card refreshed in the dashboard.";
    case "forbidden":
      return "Only the person who asked for this task can use its buttons.";
    case "already_done":
      return "This button already ran.";
    case "disabled":
      return "Card buttons are turned off on this swarm.";
    case "unknown_action":
      return "This button has no action.";
    case "not_allowlisted":
      return "This button's script is not allowlisted for card buttons.";
    case "script_changed":
      return "This button's script changed since it was allowlisted. An admin must re-pin it.";
    case "running":
      return "This button is already running. Try again in a moment.";
    case "rate_limited":
      return `This button ran recently. Try again in ${result.retryAfterSec}s.`;
    case "script_failed":
    case "invalid_output":
      return `Refresh failed: ${result.error}`;
  }
}

/**
 * Runs the action a spec Button names. The Slack click, the Chat SDK click
 * and the web route call it. Only the task requester may run it. A `follow_up` runs once per
 * task and action; a `script` action can run again after its cooldown.
 */
export async function runTaskUiAction({
  taskId,
  actionId,
  surface,
  actorUserId,
  slackUserId,
}: {
  taskId: string;
  actionId: string;
  surface: TaskUiActionSurface | "chat";
  actorUserId: string | undefined;
  slackUserId?: string;
}): Promise<TaskUiActionResult> {
  if (!isEnvFlagEnabled("UI_SPEC_ACTIONS_ENABLED", true)) return { status: "disabled" };
  // shortcut: the run row's CHECK allows only 'slack' and 'web', so a Chat SDK
  // click is stored as 'web'; add a 'chat' surface by migration when audits must tell them apart.
  const runSurface: TaskUiActionSurface = surface === "chat" ? "web" : surface;

  const task = await getTaskById(taskId);
  const stored = task ? await getTaskUiSpec(taskId) : null;
  const action =
    stored?.actions && Object.hasOwn(stored.actions, actionId)
      ? stored.actions[actionId]
      : undefined;
  if (!task || !stored || !action) return { status: "unknown_action" };

  if (!actorUserId || actorUserId !== task.requestedByUserId) return { status: "forbidden" };

  if (action.kind === "script") {
    return await runTaskUiScriptAction({
      task,
      actionId,
      action,
      stored,
      surface: runSurface,
      actorUserId,
      slackUserId,
    });
  }

  const reserved = await reserveTaskUiActionRun({
    taskId,
    actionId,
    surface: runSurface,
    slackUserId,
    userId: actorUserId,
  });
  if (reserved === "exists") return { status: "already_done" };

  // The same task the Slack follow-up modal creates. A failed create releases
  // the reservation, so a later click can retry.
  let followUp: Awaited<ReturnType<typeof createTaskWithSiblingAwareness>>;
  try {
    const lead = await getLeadAgent();
    followUp = await createTaskWithSiblingAwareness(
      action.prompt,
      {
        agentId: lead?.id,
        routingReason: lead ? "skill" : undefined,
        routingSource: lead ? "engine_default" : undefined,
        // "chat" makes the relay post the answer to the chat thread the task inherits.
        source: surface === "web" ? "ui" : surface,
        parentTaskId: taskId,
        inheritParentOutputSchema: false,
        slackChannelId: task.slackChannelId,
        slackThreadTs: task.slackThreadTs,
        slackUserId,
        requestedByUserId: actorUserId,
        contextKey:
          task.slackChannelId && task.slackThreadTs
            ? slackContextKey({ channelId: task.slackChannelId, threadTs: task.slackThreadTs })
            : undefined,
      },
      { origin: surface === "slack" ? "slack" : "rest" },
    );
  } catch (error) {
    await releaseTaskUiActionRun(taskId, actionId);
    throw error;
  }
  await setTaskUiActionResult(taskId, actionId, followUp.id);
  return { status: "started", taskId: followUp.id };
}
