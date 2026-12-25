import { webApi } from "@slack/bolt";
import type { WebClient } from "@slack/web-api";
import { getLogsByTaskIdChronological, getSlackTasksInThread, getTaskById } from "../be/db";
import { terminalReactionEvent } from "../integrations/reaction-events";
import { recordSlackReactionInvalidName } from "../otel";
import { type AgentTask, isPausedOnQuestion, isTerminalTaskStatus } from "../types";
import { scrubSecrets } from "../utils/secret-scrubber";
import { getSlackApp } from "./app";
import {
  reactionName,
  SLACK_REACTION_CONFIG_KEYS,
  SLACK_REACTION_DEFAULTS,
  type SlackReactionEvent,
} from "./reaction-shortcode";
import {
  askContinuations,
  deferralWakes,
  isAwaitingPerson,
  isAwaitingWake,
  isDeferredTask,
} from "./task-output";

export { reactionName, type SlackReactionEvent } from "./reaction-shortcode";

type SlackReactionClient = Pick<WebClient, "reactions">;

/**
 * The acceptance-stage events whose configured reaction is removed when a
 * task reaches a terminal state. This is the configurable form of the fixed
 * `["eyes", "heavy_plus_sign", "zap", "speech_balloon"]` list: the same four
 * events, resolved through the same `SLACK_REACTION_*` keys that applied them.
 */
const ACCEPTANCE_EVENTS: readonly SlackReactionEvent[] = ["accepted", "buffered", "now", "steered"];

const reactionClients = new WeakMap<WebClient, SlackReactionClient>();

/**
 * The client reactions go through. On a 429 a Web API client pauses its queue
 * for every method, so a rate-limited reaction on the shared Bolt client holds
 * back replies and cards. This sibling has its own queue. Anything that is not
 * a real `WebClient` (a test double) is used as it is.
 */
function reactionClient(client: SlackReactionClient): SlackReactionClient {
  if (!(client instanceof webApi.WebClient)) return client;
  let sibling = reactionClients.get(client);
  if (!sibling) {
    sibling = new webApi.WebClient(client.token ?? process.env.SLACK_BOT_TOKEN, {
      slackApiUrl: client.slackApiUrl,
    });
    reactionClients.set(client, sibling);
  }
  return sibling;
}

function slackErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const data = "data" in error ? error.data : undefined;
  if (!data || typeof data !== "object" || !("error" in data)) return undefined;
  return typeof data.error === "string" ? data.error : undefined;
}

/**
 * Add one reaction, with the shared `invalid_name` fallback and error
 * handling. When Slack rejects the configured name, log once, count it, and
 * retry once with the built-in default for that event.
 */
async function addReaction(
  client: SlackReactionClient,
  channel: string,
  timestamp: string,
  name: string | null,
  event: SlackReactionEvent | undefined,
): Promise<void> {
  if (!name) return;
  const reactions = reactionClient(client).reactions;
  try {
    await reactions.add({ channel, name, timestamp });
  } catch (error) {
    if (slackErrorCode(error) === "already_reacted") return;
    if (slackErrorCode(error) === "invalid_name") {
      const keyLabel = event ? SLACK_REACTION_CONFIG_KEYS[event] : "the SLACK_REACTION_* key";
      console.error(
        scrubSecrets(
          `[Slack] reaction "${name}" for event ${event ?? "unknown"} rejected by Slack (invalid_name); check ${keyLabel}`,
        ),
      );
      recordSlackReactionInvalidName(event ?? "unknown");
      // Always attempt the one default fallback, even when the rejected name
      // already equals it (Slack's rejection isn't assumed to be permanent)
      // and even when `event` is unknown (fall back to a universally-valid
      // built-in reaction rather than leaving the message with none at all).
      const fallback = event ? SLACK_REACTION_DEFAULTS[event] : SLACK_REACTION_DEFAULTS.completed;
      try {
        await reactions.add({ channel, name: fallback, timestamp });
      } catch (fallbackError) {
        console.log(
          scrubSecrets(
            `[Slack] ${fallback} acknowledgement reaction failed: ${fallbackError instanceof Error ? fallbackError.message : fallbackError}`,
          ),
        );
      }
      return;
    }
    console.log(
      scrubSecrets(
        `[Slack] ${name} acknowledgement reaction failed: ${error instanceof Error ? error.message : error}`,
      ),
    );
  }
}

/**
 * Acknowledge that the swarm accepted a Slack message.
 *
 * Reactions are best-effort feedback only: Slack API failures must never block
 * message ingestion or task creation. Slack reports repeated acknowledgements
 * as `already_reacted`, which is an expected no-op.
 */
export async function ackSlackMessage(
  client: SlackReactionClient,
  channel: string,
  timestamp: string,
  name: string | null,
  event?: SlackReactionEvent,
): Promise<void> {
  await addReaction(client, channel, timestamp, name, event);
}

/**
 * Replace this bot's acceptance reaction with the terminal task outcome.
 *
 * Removal is stateless: every currently configured acceptance-stage name is
 * removed, then the terminal reaction is added. `reactions.remove` only ever
 * removes the calling bot user's own reaction, so a human's or another bot's
 * same-named reaction is untouched, and `no_reaction` is the expected answer
 * for a name this bot never applied to the message. No process state is
 * consulted, so an API restart between acceptance and finalization does not
 * change the outcome.
 */
export async function finalizeSlackMessageReaction(
  client: SlackReactionClient,
  channel: string,
  timestamp: string,
  outcome: string | null,
  event?: SlackReactionEvent,
): Promise<void> {
  const names = new Set(
    ACCEPTANCE_EVENTS.map((acceptanceEvent) => reactionName(acceptanceEvent)).filter(
      (name): name is string => name !== null,
    ),
  );
  const reactions = reactionClient(client).reactions;
  // Each removal targets a different name and absorbs its own error, so the
  // (at most ACCEPTANCE_EVENTS.length) calls run together. The outcome
  // reaction still waits for all of them: an outcome name that matches an
  // acceptance name must not be removed after it is added.
  await Promise.all(
    Array.from(names, async (name) => {
      try {
        await reactions.remove({ channel, name, timestamp });
      } catch (error) {
        const code = slackErrorCode(error);
        if (code === "no_reaction" || code === "message_not_found" || code === "invalid_name")
          return;
        console.log(
          scrubSecrets(
            `[Slack] ${name} acknowledgement reaction removal failed: ${error instanceof Error ? error.message : error}`,
          ),
        );
      }
    }),
  );

  await addReaction(client, channel, timestamp, outcome, event);
}

/**
 * Mark a Slack message as seen but not taken: drop this bot's acceptance
 * reactions and add the configured skip reaction (`SLACK_REACTION_SKIPPED`,
 * default `mute`). Shared by the `skipped` task status and the
 * `pre.task.create` extension block, so both look the same in the thread.
 * Reactions only: a skip never posts a message, so it notifies no one.
 */
export async function skipSlackMessageReaction(
  client: SlackReactionClient,
  channel: string,
  timestamp: string,
): Promise<void> {
  await finalizeSlackMessageReaction(
    client,
    channel,
    timestamp,
    reactionName("skipped"),
    "skipped",
  );
}

/**
 * The reaction to apply for one finalization: the shortcode to send, plus the
 * configurable event it came from when there is one. A choice with no `event`
 * is a fixed built-in shortcode, so it opts out of the `invalid_name` fallback
 * that only makes sense for operator-configured names.
 */
export type SlackReactionChoice = { name: string | null; event?: SlackReactionEvent };

/** The reaction choice for a task's terminal outcome, honouring operator config. */
export function terminalReactionChoice(task: AgentTask): SlackReactionChoice {
  const event: SlackReactionEvent =
    task.status === "skipped" ? "skipped" : terminalReactionEvent(task.status);
  return { name: reactionName(event), event };
}

/**
 * The trigger message's terminal event. A skipped task did not answer, so it
 * does not count against the tasks that did: the skip reaction shows only when
 * every linked task skipped. A deferral is stored `completed` but its outcome
 * is its wake-up's, which is also linked, so it does not count either.
 */
function linkedTasksReactionEvent(linkedTasks: AgentTask[]): SlackReactionEvent {
  // Nor does a task paused on a question: its continuation is linked and answers.
  const answered = linkedTasks.filter(
    (task) => task.status !== "skipped" && !isDeferredTask(task) && !isPausedOnQuestion(task),
  );
  if (answered.length === 0) return "skipped";
  return answered.every((task) => task.status === "completed") ? "completed" : "failed";
}

/** Finalize acknowledgement reactions that were added to Slack steer messages. */
export async function finalizeSlackSteerReactions(
  tasks: AgentTask[],
  reactionFor: (task: AgentTask) => SlackReactionChoice,
): Promise<void> {
  const app = getSlackApp();
  if (!app) return;

  for (const task of tasks) {
    const { name, event } = reactionFor(task);
    for (const log of await getLogsByTaskIdChronological(task.id)) {
      if (log.eventType !== "task_steering" || log.newValue !== "slack_reaction") continue;
      const { slackChannelId: channelId, slackMessageTs: timestamp } = JSON.parse(log.metadata!);
      void finalizeSlackMessageReaction(app.client, channelId, timestamp, name, event).catch(
        (error) =>
          console.error(
            `[Slack] Failed to finalize steer reaction for ${channelId}/${timestamp}:`,
            error,
          ),
      );
    }
  }
}

// Deferral chains are short; the cap only guards against a parent cycle.
const MAX_DEFERRAL_CHAIN_HOPS = 10;

/**
 * The Slack message a task answers. A deferral's wake-up does not inherit
 * `slackTriggerMessageTs`, so walk its `parentTaskId` chain back to the task
 * that deferred on the human's message.
 */
async function triggerMessageTs(task: AgentTask): Promise<string | undefined> {
  let current: AgentTask | null = task;
  for (let hop = 0; current && hop <= MAX_DEFERRAL_CHAIN_HOPS; hop++) {
    if (current.slackTriggerMessageTs) return current.slackTriggerMessageTs;
    if (current.taskType !== "deferred" || !current.parentTaskId) return undefined;
    current = await getTaskById(current.parentTaskId);
  }
  return undefined;
}

/** The tasks answering `timestamp`, plus the wake-ups that continue them. */
function tasksAnsweringTrigger(threadTasks: AgentTask[], timestamp: string): AgentTask[] {
  const linked = threadTasks.filter((task) => task.slackTriggerMessageTs === timestamp);
  for (let index = 0; index < linked.length; index++) {
    const task = linked[index]!;
    for (const wake of [
      ...deferralWakes(task, threadTasks),
      ...askContinuations(task, threadTasks),
    ]) {
      if (!linked.includes(wake)) linked.push(wake);
    }
  }
  return linked;
}

export async function finalizeTerminalSlackReactions(tasks: AgentTask[]): Promise<void> {
  const app = getSlackApp();
  if (!app) return;

  const triggers = new Map<string, { channelId: string; threadTs: string; timestamp: string }>();
  for (const task of tasks) {
    if (!task.slackChannelId || !task.slackThreadTs) continue;
    const timestamp = await triggerMessageTs(task);
    if (!timestamp) continue;
    const key = `${task.slackChannelId}\0${timestamp}`;
    triggers.set(key, {
      channelId: task.slackChannelId,
      threadTs: task.slackThreadTs,
      timestamp,
    });
  }

  for (const { channelId, threadTs, timestamp } of triggers.values()) {
    const threadTasks = await getSlackTasksInThread(channelId, threadTs);
    const linkedTasks = tasksAnsweringTrigger(threadTasks, timestamp);
    // A parked deferral is stored `completed`, but the message is not
    // answered yet: keep 👀 until its wake-up settles.
    if (
      linkedTasks.length === 0 ||
      linkedTasks.some(
        (task) =>
          !isTerminalTaskStatus(task.status) ||
          isAwaitingWake(task, threadTasks) ||
          isAwaitingPerson(task, threadTasks),
      )
    ) {
      continue;
    }
    const event = linkedTasksReactionEvent(linkedTasks);
    const finalized =
      event === "skipped"
        ? skipSlackMessageReaction(app.client, channelId, timestamp)
        : finalizeSlackMessageReaction(
            app.client,
            channelId,
            timestamp,
            reactionName(event),
            event,
          );
    void finalized.catch((error) =>
      console.error(`[Slack] Failed to finalize reaction for ${channelId}/${timestamp}:`, error),
    );
  }

  await finalizeSlackSteerReactions(tasks, terminalReactionChoice);
}
