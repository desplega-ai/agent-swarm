import { createLogEntry, getLatestActiveTaskInThread, getLatestLeadTaskInThread } from "../be/db";
import { autoShareSlackSession } from "../be/session-shares";
import { requestSteering } from "../be/steering";
import type { AgentTask, SteerResult } from "../types";
import { isSteeringEnabled } from "../utils/steering-enabled";
import type { SlackParticipantResolution } from "./enrich";

export interface SlackThreadSteeringRequest {
  channelId: string;
  threadTs: string;
  message: string;
  messageTimestamps?: string[];
  requestedByUserId?: string;
  slackUserId?: string;
}

export interface SlackThreadSteeringResult {
  task: AgentTask;
  result: SteerResult;
}

async function configuredSteeringTarget(
  channelId: string,
  threadTs: string,
): Promise<AgentTask | null> {
  switch (process.env.SLACK_THREAD_STEERING ?? "lead") {
    case "lead":
      return getLatestLeadTaskInThread(channelId, threadTs);
    case "all":
      return getLatestActiveTaskInThread(channelId, threadTs);
    default:
      return null;
  }
}

/**
 * Request steering for the configured Slack thread target, if it is currently
 * in progress. Unset configuration targets the lead; explicit off or invalid
 * values return null so Slack preserves its task-creation behavior.
 */
export async function requestSlackThreadSteering(
  args: SlackThreadSteeringRequest,
): Promise<SlackThreadSteeringResult | null> {
  if (!isSteeringEnabled()) return null;

  const task = await configuredSteeringTarget(args.channelId, args.threadTs);
  if (!task || task.status !== "in_progress") return null;

  const mode =
    process.env.SLACK_THREAD_STEERING_MODE?.trim().toLowerCase() === "queue" ? "queue" : "steer";
  const result = await requestSteering({
    taskId: task.id,
    message: args.message,
    mode,
    onUnsupported: "degrade",
    source: "slack",
    createdByKind: "user",
    createdByUserId: args.requestedByUserId,
    messageTimestamps: args.messageTimestamps,
    slack: { channelId: args.channelId, threadTs: args.threadTs, userId: args.slackUserId },
  });
  for (const messageTs of args.messageTimestamps ?? []) {
    await createLogEntry({
      eventType: "task_steering",
      taskId: task.id,
      newValue: "slack_reaction",
      metadata: { slackChannelId: args.channelId, slackMessageTs: messageTs },
    });
  }

  return { task, result };
}

/**
 * A steered message creates no task, so task creation's auto-share never sees
 * its sender. Share the steered session with them here, under the same rules
 * (`autoShareSlackSession`: registered internal users only). `resolveSender`
 * runs only after a successful steer. Best effort: a failure never fails the
 * steer.
 */
export async function autoShareSteeredSession(
  taskId: string,
  slackUserId: string,
  resolveSender: () => Promise<SlackParticipantResolution | undefined>,
): Promise<void> {
  try {
    const sender = await resolveSender();
    if (!sender?.userId) return;
    await autoShareSlackSession(taskId, {
      people: [{ slackUserId, userId: sender.userId, trust: sender.trust }],
      more: 0,
    });
  } catch (error) {
    console.error("[Slack] Steered session auto-share failed:", error);
  }
}

/** Thread acknowledgement for buffered messages added to a task Lead has not started. */
export function formatSlackFoldAck(count: number): string {
  return `:speech_balloon: _${count === 1 ? "Your message was" : `${count} messages were`} added to the queued task._`;
}

/** Build an honest thread acknowledgement for the core service outcome. */
export function formatSlackSteeringAck(result: SteerResult): string {
  if (result.outcome === "promoted") {
    return ":speech_balloon: _Your message was queued as a follow-up task._";
  }
  // Only an operator who chose `steer` expects an interrupt; the default queues quietly.
  if (result.degradedFrom && process.env.SLACK_THREAD_STEERING_MODE?.trim()) {
    return ":speech_balloon: _Interrupt steering is unavailable for this task, so your message was queued._";
  }
  return result.outcome === "steered"
    ? ":speech_balloon: _Your steering message was sent to the active task._"
    : ":speech_balloon: _Your steering message was queued for the active task._";
}
