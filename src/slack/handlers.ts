import type { App } from "@slack/bolt";
import type { WebClient } from "@slack/web-api";
import { z } from "zod";
import {
  getAgentById,
  getAgentWorkingOnThread,
  getAllAgents,
  getLeadAgent,
  getMostRecentTaskInThread,
  getTasksByAgentId,
  isExtensionAgent,
} from "../be/db";
import { SteeringBlockedError } from "../be/steering";
import { dispatchPre } from "../extensions/dispatcher";
import { slackContextKey } from "../tasks/context-key";
import { TaskCreationBlockedError } from "../tasks/errors";
import { scrubSecrets } from "../utils/secret-scrubber";
import { workflowEventBus } from "../workflows/event-bus";
import { ackSlackMessage, reactionName } from "./ack";
import { buildTreeBlocks, type TreeNode } from "./blocks";
import {
  enrichSlackUserEmail,
  getSlackUserTeam,
  isOurSlackTeam,
  resolveSlackParticipant,
  resolveSlackUserId,
} from "./enrich";
import { wasEventSeen } from "./event-dedup";
import type { SlackFile } from "./files";
import {
  ignoreSlackInbound,
  isAdmittedSlackDelivery,
  noteSlackInboundSideEffect,
  reportSlackInboundFailure,
} from "./inbound-dispatch";
import {
  buildEffectiveText,
  createSlackTaskWithFiles,
  fetchSlackFiles,
  notifySlackFileFailures,
  type SlackFileFailure,
} from "./inbound-files";
import {
  broadcastMatches,
  extractTaskFromMessage,
  isAddressedToOtherUser,
  routeMessage,
} from "./router";
import type { AgentMatch } from "./types";
// Side-effect import: registers all Slack event templates in the in-memory registry
import "./templates";
import { isEnvFlagEnabled } from "../utils/env-flag";
import {
  getChannelBlockReason,
  invalidateChannelExternality,
  isBlockExternalEnabled,
  leaveExternalChannel,
  shouldBlockChannel,
} from "./external-channel";
import {
  isSlackLeaveThreadCommand,
  isSlackLeaveThreadDisabled,
  leaveSlackThread,
  SLACK_LEFT_THREAD_CONFIRMATION,
  shouldSkipLeftSlackThread,
} from "./left-threads";
import { collectSlackMessageFiles, slackInboundMessageText } from "./message-text";
import { ensureSlackThreadPresentation, isSlackRenderV2Enabled } from "./render-v2";
import {
  autoShareSteeredSession,
  formatSlackSteeringAck,
  requestSlackThreadSteering,
} from "./steering";
import { bufferThreadMessage, getBufferMessageCount, instantFlush } from "./thread-buffer";
import { buildSlackThreadSnapshot, type SlackThreadSnapshot } from "./thread-participants";
import { registerTreeMessage } from "./watcher";
import { isSlackWorkflowBotAllowed } from "./workflow-bots";

/** Runtime check for `pre.slack.route` modifications (mirrors `SlackRouteModify`). */
const SlackRouteModifySchema = z
  .object({
    target: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("agent"), agentId: z.string().min(1) }).strict(),
      z.object({ kind: z.literal("lead") }).strict(),
      z.object({ kind: z.literal("broadcast") }).strict(),
    ]),
  })
  .strict();

/**
 * Configuration for user filtering.
 */
export interface UserFilterConfig {
  allowedEmailDomains: string[];
  allowedUserIds: string[];
}

/** The SLACK_ALLOWED_* env vars, read on each call so a config reload applies at once. */
function envUserFilterConfig(): UserFilterConfig {
  return {
    allowedEmailDomains: (process.env.SLACK_ALLOWED_EMAIL_DOMAINS || "")
      .split(",")
      .map((d) => d.trim().toLowerCase())
      .filter(Boolean),
    allowedUserIds: (process.env.SLACK_ALLOWED_USER_IDS || "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean),
  };
}

/**
 * Core logic for checking if a user is allowed based on email and/or user ID.
 * Exported for testing.
 *
 * @param userId - The Slack user ID to check
 * @param email - The user's email address (or null if unknown)
 * @param config - The filtering configuration
 * @returns true if the user is allowed, false otherwise
 */
export function checkUserAccess(
  userId: string,
  email: string | null,
  config: UserFilterConfig,
): boolean {
  const { allowedEmailDomains: domains, allowedUserIds: userIds } = config;

  // If no filtering configured, allow all users (backwards compatible)
  if (domains.length === 0 && userIds.length === 0) {
    return true;
  }

  // Check user ID whitelist first (fast path)
  if (userIds.includes(userId)) {
    return true;
  }

  // No email domains configured and not in user whitelist
  if (domains.length === 0) {
    return false;
  }

  // No email available
  if (!email) {
    return false;
  }

  // Extract and validate domain
  const domain = email.split("@")[1]?.toLowerCase();
  if (!domain) {
    return false;
  }

  return domains.includes(domain);
}

/**
 * Pass as `isUserAllowed`'s `userTeam` for an event that carries no `user_team`: the
 * sender's team is then read from `users.info`. `Symbol.for` keeps it equal across
 * module copies.
 */
export const LOOKUP_USER_TEAM: unique symbol = Symbol.for("agent-swarm.slack.lookup-user-team");

/**
 * Check if a user is allowed to interact with the swarm.
 * Returns true if filtering is disabled, user is in whitelist, or user's email domain is allowed.
 * The allow/deny decision is `checkUserAccess`; this wrapper only adds the lazy email lookup
 * and the deny logs. The config comes from the SLACK_ALLOWED_* env vars, read on each call.
 */
export async function isUserAllowed(
  client: WebClient,
  userId: string,
  userTeam?: string | typeof LOOKUP_USER_TEAM,
): Promise<boolean> {
  const config = envUserFilterConfig();
  // Decide without an email first: filtering off and allowlisted IDs pass, and with no
  // email domains configured an unlisted ID is denied. Only domain checks need a lookup.
  const allowedWithoutEmail = checkUserAccess(userId, null, config);
  if (allowedWithoutEmail || config.allowedEmailDomains.length === 0) {
    return allowedWithoutEmail;
  }

  // A sender from another Slack team (Slack Connect) carries a profile email its own
  // team set, so the email domain does not admit it; only the user ID allowlist does.
  // An unknown team on either side fails closed.
  const team =
    userTeam === LOOKUP_USER_TEAM ? (await getSlackUserTeam(client, userId))?.teamId : userTeam;
  if (userTeam === LOOKUP_USER_TEAM && !team) {
    console.log(`[Slack] User ${userId} has no readable Slack team, denying email-domain access`);
    return false;
  }
  const sameTeam = team ? await isOurSlackTeam(client, team, userId) : true;
  if (sameTeam !== true) {
    console.log(
      sameTeam === false
        ? `[Slack] User ${userId} is from another Slack team, denying email-domain access`
        : `[Slack] User ${userId}: our own Slack team is unknown, denying email-domain access`,
    );
    return false;
  }

  // Check email domain — uses kv-backed enrichment (24h TTL, only success cached).
  const email = await enrichSlackUserEmail(client, userId);
  const allowed = checkUserAccess(userId, email, config);

  if (!allowed) {
    const domain = email?.split("@")[1]?.toLowerCase();
    if (!email) {
      console.log(`[Slack] User ${userId} has no email, denying access`);
    } else if (!domain) {
      console.log(`[Slack] User ${userId} has invalid email format, denying access`);
    } else {
      console.log(`[Slack] User ${userId} email domain "${domain}" not in allowed list`);
    }
  }
  return allowed;
}

interface MessageEvent {
  type: string;
  subtype?: string;
  bot_id?: string;
  text?: string;
  user?: string;
  channel: string;
  ts: string;
  thread_ts?: string;
  /** The sender's Slack team; differs from ours for a Slack Connect guest. */
  user_team?: string;
  channel_type?: string;
  files?: SlackFile[];
  assistant_thread?: Record<string, unknown>;
}

/**
 * Check if a Slack message event is from a bot/agent.
 * Exported for testing.
 *
 * Bot messages can be identified by:
 * - `subtype === "bot_message"` (traditional Slack API)
 * - `bot_id` present (newer Slack API, may lack subtype)
 * - `user` matches the bot's own user ID (catches edge cases where
 *    messages posted with `username` override lack `bot_id`)
 *
 * Note: intentionally does NOT filter on `app_id`/`bot_profile`/`username` —
 * those signals also appear on human messages sent via Slack apps that proxy
 * a user (e.g. Claude.ai's Slack integration sends with `app_id` + `bot_profile`
 * set, but the poster is still a real human). Filtering those drops legitimate
 * human @mentions of the swarm.
 */
export function isBotMessage(
  event: { subtype?: string; bot_id?: string; user?: string },
  botUserId?: string | null,
): boolean {
  if (event.subtype === "bot_message") return true;
  if (event.bot_id) return true;
  if (botUserId && event.user === botUserId) return true;
  return false;
}

// Cache for bot's own user ID (avoids redundant auth.test calls)
let cachedBotUserId: string | null = null;

// Cache for bot's own bot_id (auth.test). Persona-override messages
// (username/icon_emoji) carry `bot_id` but not `user`, so this is needed to
// recognize swarm-authored messages that the `cachedBotUserId` check would miss.
let cachedBotId: string | null = null;

// Cache: `${channelId}:${threadTs}` → whether our swarm bot authored the thread
// root. A thread's root author never changes, so caching is permanently correct.
// Bounded to avoid unbounded growth in long-running processes.
const swarmThreadRootCache = new Map<string, boolean>();
const SWARM_THREAD_ROOT_CACHE_MAX = 1000;

/** Reset Slack handler caches between tests that exercise production handlers. */
export function resetSlackHandlerCachesForTesting(): void {
  cachedBotUserId = null;
  cachedBotId = null;
  swarmThreadRootCache.clear();
}

/**
 * Pure check: does the given thread-root message belong to our own swarm bot?
 * Exported for testing.
 *
 * Matches OUR bot specifically (not any bot in the workspace):
 * - non-persona posts carry `user === <our bot user id>`
 * - persona posts (username/icon_emoji override) carry `bot_id === <our bot id>`
 *   but typically omit `user`
 */
export function isSwarmThreadRoot(
  root: { bot_id?: string; user?: string } | undefined,
  botUserId: string | null,
  botId: string | null,
): boolean {
  if (!root) return false;
  if (botUserId && root.user === botUserId) return true;
  if (botId && root.bot_id === botId) return true;
  return false;
}

/**
 * Returns true if the root message of the given thread was posted by our own
 * swarm bot (a proactive/standalone message the swarm started). Used to treat
 * human replies to swarm-initiated threads as follow-ups that don't require an
 * @mention. Result is cached per thread.
 */
async function wasThreadStartedBySwarm(
  client: WebClient,
  channelId: string,
  threadTs: string,
): Promise<boolean> {
  const key = `${channelId}:${threadTs}`;
  const cached = swarmThreadRootCache.get(key);
  if (cached !== undefined) return cached;

  let startedBySwarm = false;
  try {
    const resp = await client.conversations.replies({
      channel: channelId,
      ts: threadTs,
      limit: 1,
      inclusive: true,
    });
    const root = resp.messages?.[0] as { bot_id?: string; user?: string } | undefined;
    startedBySwarm = isSwarmThreadRoot(root, cachedBotUserId, cachedBotId);
  } catch (error) {
    console.error("[Slack] Failed to check whether thread was started by swarm:", error);
  }

  // Evict oldest entry (insertion-ordered Map) once the cap is reached.
  if (swarmThreadRootCache.size >= SWARM_THREAD_ROOT_CACHE_MAX) {
    const oldest = swarmThreadRootCache.keys().next().value;
    if (oldest !== undefined) swarmThreadRootCache.delete(oldest);
  }
  swarmThreadRootCache.set(key, startedBySwarm);
  return startedBySwarm;
}

/**
 * True when a thread has swarm activity: either an agent is actively working
 * the thread, or the swarm itself posted the thread's root message. This is
 * the single gate for every ADDITIVE_SLACK ingress path — the normal buffer
 * and the `!now` override must share it so they cannot drift out of sync.
 */
async function hasSwarmThreadActivity(
  client: WebClient,
  channelId: string,
  threadTs: string,
): Promise<boolean> {
  return (
    (await getAgentWorkingOnThread(channelId, threadTs)) !== null ||
    (await wasThreadStartedBySwarm(client, channelId, threadTs))
  );
}

/**
 * Thread context and participants for a task triggered by `msg`. A top-level
 * message has no context; its author is the only participant.
 */
function getThreadContext(
  client: WebClient,
  msg: MessageEvent & { user: string },
  botUserId: string,
): Promise<SlackThreadSnapshot> {
  return buildSlackThreadSnapshot(client, {
    channelId: msg.channel,
    threadTs: msg.thread_ts,
    excludeTs: new Set([msg.ts]),
    botUserId,
    senders: [{ userId: msg.user, text: msg.text ?? "", userTeam: msg.user_team }],
    sampleEventType: "thread_participant",
  });
}

// Message deduplication (prevents duplicate event processing)
const processedMessages = new Set<string>();
const MESSAGE_DEDUP_TTL = 60_000; // 1 minute

function isMessageProcessed(messageKey: string): boolean {
  if (processedMessages.has(messageKey)) {
    console.log(`[Slack] Duplicate event detected: ${messageKey}`);
    return true;
  }
  processedMessages.add(messageKey);
  setTimeout(() => processedMessages.delete(messageKey), MESSAGE_DEDUP_TTL);
  console.log(`[Slack] Processing new message: ${messageKey}`);
  return false;
}

// Rate limiting
const rateLimitMap = new Map<string, number>();
const RATE_LIMIT_WINDOW = 60_000; // 1 minute
const MAX_REQUESTS_PER_WINDOW = 10;

function checkRateLimit(userId: string): boolean {
  const userRequests = rateLimitMap.get(userId) || 0;

  if (userRequests >= MAX_REQUESTS_PER_WINDOW) {
    return false;
  }

  rateLimitMap.set(userId, userRequests + 1);

  // Decrement after window
  setTimeout(() => {
    const current = rateLimitMap.get(userId) || 0;
    if (current > 0) {
      rateLimitMap.set(userId, current - 1);
    }
  }, RATE_LIMIT_WINDOW);

  return true;
}

/**
 * A post from a bot listed in SLACK_WORKFLOW_BOT_IDS: emit the `slack.message`
 * workflow event and stop. It keeps the dedupe, external-channel and
 * left-thread gates of a human message, and never reaches mention routing,
 * buffering or task creation.
 */
async function emitBotWorkflowEvent(
  client: WebClient,
  bot: MessageEvent,
  body: unknown,
): Promise<void> {
  const messageKey = `${bot.channel}:${bot.ts}`;
  if (!isAdmittedSlackDelivery() && isMessageProcessed(messageKey)) {
    return ignoreSlackInbound("duplicate_message");
  }
  if (
    await shouldBlockChannel(
      client,
      bot.channel,
      (body as { is_ext_shared_channel?: boolean } | undefined)?.is_ext_shared_channel,
    )
  ) {
    return ignoreSlackInbound("external_channel");
  }
  if (await shouldSkipLeftSlackThread(bot.channel, bot.thread_ts, false)) {
    return ignoreSlackInbound("thread_left");
  }
  console.log(`[Slack] Bot ${bot.bot_id} in ${bot.channel}: workflow event only`);
  noteSlackInboundSideEffect("workflow_event");
  workflowEventBus.emit("slack.message", {
    channel: bot.channel,
    channelId: bot.channel,
    text: bot.text ?? "",
    user: bot.user,
    userId: bot.user,
    botId: bot.bot_id,
    ts: bot.ts,
    threadTs: bot.thread_ts,
  });
}

export function registerMessageHandler(app: App): void {
  // Handle all message events
  app.event("message", async ({ event, body, context, client, say }) => {
    // Slack retries deliveries on 3s timeout / 5xx. Drop the duplicates
    // before any task-creation work runs (DES-293). A delivery admitted from a
    // durable receipt was already deduplicated by its unique key.
    const eventId = body?.event_id;
    if (!isAdmittedSlackDelivery() && wasEventSeen(eventId)) {
      console.log(
        `[Slack] dropping Slack retry: event_id=${eventId ?? "unknown"} channel=${event.channel ?? "unknown"} ts=${event.ts ?? "unknown"} thread_ts=${("thread_ts" in event ? event.thread_ts : undefined) ?? "unknown"} retry_num=${context?.retryNum ?? "unknown"} retry_reason=${context?.retryReason ?? "unknown"}`,
      );
      return ignoreSlackInbound("duplicate_event");
    }

    const msg = event as MessageEvent;

    // Ignore message_changed events
    if (msg.subtype === "message_changed") return ignoreSlackInbound("message_changed");

    // Cache bot user ID on first message (avoids calling auth.test on every event)
    if (!cachedBotUserId) {
      try {
        const authResult = await client.auth.test();
        cachedBotUserId = authResult.user_id as string;
        cachedBotId = (authResult.bot_id as string | undefined) ?? null;
      } catch (error) {
        console.error("[Slack] Failed to cache bot user ID:", error);
      }
    }

    // Ignore bot messages — checks subtype, bot_id, AND bot user ID.
    // The user ID check is critical: messages posted with `username` override
    // (e.g., via slack-reply tool) may not include bot_id in the event,
    // causing agent completion messages to be misidentified as human messages
    // and triggering duplicate task creation.
    if (isBotMessage(msg, cachedBotUserId)) {
      // SLACK_WORKFLOW_BOT_IDS: a listed bot (an alerting tool) may start
      // `slack.message` workflows. It never reaches mention routing or tasks.
      if (isSlackWorkflowBotAllowed(msg, { botId: cachedBotId, botUserId: cachedBotUserId })) {
        return emitBotWorkflowEvent(client, msg, body);
      }
      return ignoreSlackInbound("bot_message");
    }
    // Task text: `msg.text`, plus any table block it leaves out. Mention and
    // routing checks below keep reading `msg.text`.
    const messageText = slackInboundMessageText(msg);
    // Top-level files plus those of a shared/forwarded message.
    const messageFiles = collectSlackMessageFiles<SlackFile>(msg);
    const hasText = !!messageText.trim();
    const hasFiles = messageFiles.length > 0;

    // Require either text or files, and always require a user
    if ((!hasText && !hasFiles) || !msg.user) return ignoreSlackInbound("empty_message");

    // Deduplicate events (Slack can send same event twice). An admitted
    // delivery skips this cache too: a retry of a receipt released after a
    // pre-side-effect failure must not be dropped as its own duplicate.
    const messageKey = `${msg.channel}:${msg.ts}`;
    if (!isAdmittedSlackDelivery() && isMessageProcessed(messageKey)) {
      return ignoreSlackInbound("duplicate_message");
    }

    // Block external (Slack Connect) channels when SLACK_BLOCK_EXTERNAL_CHANNELS is on.
    if (
      await shouldBlockChannel(
        client,
        msg.channel,
        (body as { is_ext_shared_channel?: boolean }).is_ext_shared_channel,
      )
    ) {
      console.log(`[Slack] Ignoring message in external channel ${msg.channel}`);
      return ignoreSlackInbound("external_channel");
    }

    // Check user authorization
    if (!(await isUserAllowed(client, msg.user, msg.user_team))) {
      console.log(`[Slack] Ignoring message from unauthorized user ${msg.user}`);
      return ignoreSlackInbound("unauthorized_user");
    }

    // Check if bot was mentioned (in original text only)
    const botMentioned = !!cachedBotUserId && !!msg.text?.includes(`<@${cachedBotUserId}>`);

    // `!leave` in a thread the swarm is in: a human makes the swarm leave it,
    // in code, with no workflow event, buffering, task, or model call.
    // Any task bound to the thread counts, assigned or not, as does a thread
    // the swarm started. Checked before the left-thread gate so `@bot !leave`
    // leaves rather than rejoining. The confirmation is ephemeral, to the
    // sender only.
    if (
      msg.thread_ts &&
      !isSlackLeaveThreadDisabled() &&
      isSlackLeaveThreadCommand(msg.text, cachedBotUserId) &&
      ((await getMostRecentTaskInThread(msg.channel, msg.thread_ts)) !== null ||
        (await wasThreadStartedBySwarm(client, msg.channel, msg.thread_ts)))
    ) {
      noteSlackInboundSideEffect("thread_leave");
      await leaveSlackThread(msg.channel, msg.thread_ts, { slackUserId: msg.user });
      console.log(`[Slack] Left thread ${msg.channel}/${msg.thread_ts}: !leave from ${msg.user}`);
      try {
        await client.chat.postEphemeral({
          channel: msg.channel,
          user: msg.user,
          thread_ts: msg.thread_ts,
          text: SLACK_LEFT_THREAD_CONFIRMATION,
        });
      } catch (error) {
        console.error("[Slack] Failed to confirm !leave:", error);
      }
      return;
    }

    // A thread the swarm left (slack-leave-thread or `!leave`) stays silent until someone
    // @mentions the bot. Checked before the workflow event, buffering, routing,
    // or any AI call.
    if (await shouldSkipLeftSlackThread(msg.channel, msg.thread_ts, botMentioned)) {
      console.log(`[Slack] Skipping message in left thread ${msg.channel}/${msg.thread_ts}`);
      return ignoreSlackInbound("thread_left");
    }

    // Resolve canonical user identity via the three-step cascade:
    //   fast-path alias lookup → enrich+auto-link by email → unmapped tracker.
    // Returns undefined when no email is recoverable; task creation proceeds
    // without `requestedByUserId` and the operator triages from the Unmapped tab.
    const requestedByUserId = await resolveSlackUserId(client, msg.user, {
      sampleEventType: "message",
      sampleContext: msg.text ?? "",
      userTeam: msg.user_team,
    });

    // Keep channel/user for legacy consumers and channelId/userId for the extension contract.
    noteSlackInboundSideEffect("workflow_event");
    workflowEventBus.emit("slack.message", {
      channel: msg.channel,
      channelId: msg.channel,
      text: msg.text,
      user: msg.user,
      userId: msg.user,
      ts: msg.ts,
      threadTs: msg.thread_ts,
    });

    // Build effective text that includes attachment metadata
    const effectiveText = buildEffectiveText(msg.text, messageFiles);

    // Bot user ID (already cached from the bot message check above)
    if (!cachedBotUserId) {
      console.error(
        "[Slack] Bot user ID unavailable — skipping message to avoid silent misbehavior",
      );
      return reportSlackInboundFailure("bot_user_unavailable");
    }
    const botUserId = cachedBotUserId;

    // Detect assistant thread context. Bolt's Assistant middleware claims DM thread
    // messages with no subtype or `file_share` (`isAssistantMessage` in @slack/bolt), so
    // those — file uploads included — are handled in assistant.ts. An assistant-thread
    // message that still lands here is treated as an implicit mention so it routes to
    // the lead agent rather than being silently dropped.
    // A top-level message in a 1:1 DM with the bot is addressed to the bot too: it has no
    // `thread_ts`, so the Assistant middleware lets it through to this handler. Group DMs
    // (`mpim`) and DM thread replies keep their existing rules.
    // Guard: suppress implicit mention when the message @-mentions someone else but NOT us —
    // those messages are addressed to a different agent/user (e.g. Devin) and must not spawn.
    const isAssistantThread = !!msg.assistant_thread;
    const isTopLevelDirectMessage = msg.channel_type === "im" && !msg.thread_ts;
    const isImplicitMention =
      (isAssistantThread || isTopLevelDirectMessage) &&
      !botMentioned &&
      !isAddressedToOtherUser(effectiveText, botUserId);

    // ADDITIVE_SLACK: Check for !now command in threads
    const additiveSlack = isEnvFlagEnabled("ADDITIVE_SLACK", true);
    const requireMentionForThreadFollowup = isEnvFlagEnabled(
      "SLACK_THREAD_FOLLOWUP_REQUIRE_MENTION",
      false,
    );
    if (additiveSlack && msg.thread_ts) {
      const stripped = (msg.text ?? "").replace(/<@[A-Z0-9]+>/g, "").trim();
      if (
        stripped.startsWith("!now") &&
        (await hasSwarmThreadActivity(client, msg.channel, msg.thread_ts))
      ) {
        // Detection reads `msg.text`; the buffered text is `messageText`, which
        // keeps any table rows `msg.text` leaves out. Strip only the mentions
        // before `!now` (the bot and any routing mentions); later mentions,
        // including the bot's in a table cell, stay for rewriteSlackMentions.
        const nowMessage = messageText
          .trim()
          .replace(/^(?:<@[A-Z0-9]+>\s*)*!now\s*/, "")
          .trim();
        const threadKey = `${msg.channel}:${msg.thread_ts}`;

        console.log(
          `[Slack] !now command detected in thread ${threadKey}${nowMessage ? ` with message: "${nowMessage}"` : ""}`,
        );

        noteSlackInboundSideEffect("thread_flush");
        if (nowMessage || hasFiles) {
          await bufferThreadMessage(
            msg.channel,
            msg.thread_ts,
            nowMessage,
            msg.user,
            msg.ts,
            messageFiles,
            botUserId,
            msg.user_team,
          );
        }

        // Instant flush — no dependency
        await instantFlush(threadKey);

        await ackSlackMessage(client, msg.channel, msg.ts, reactionName("now"), "now");

        return;
      }
    }

    // ADDITIVE_SLACK: Buffer non-mention thread messages.
    // Skip if the message @-mentions someone other than our bot (e.g. "@Devin wdyt?"):
    // that message is directed at a different bot/user and must not be fed to
    // the swarm as an implicit follow-up. SLACK_THREAD_WAKE_ON_ANY_MESSAGE=true
    // turns this skip off.
    if (additiveSlack && !botMentioned && msg.thread_ts && !requireMentionForThreadFollowup) {
      if (isAddressedToOtherUser(effectiveText, botUserId)) {
        console.log(
          `[Slack] Skipping ADDITIVE buffer in ${msg.channel}/${msg.thread_ts}: message mentions another user`,
        );
        return ignoreSlackInbound("other_user_mention");
      }
      // Treat the thread as having swarm activity if either:
      //  - a Slack task is already linked to it (someone started it via @mention), or
      //  - the swarm itself posted the thread's root message (a proactive/standalone
      //    message the swarm started). In the latter case there is no task row yet,
      //    so the human's reply would otherwise require an @mention. The Slack lookup
      //    is skipped when a task already matches.
      const hasSwarmActivity = await hasSwarmThreadActivity(client, msg.channel, msg.thread_ts);

      if (hasSwarmActivity) {
        const threadKey = `${msg.channel}:${msg.thread_ts}`;
        noteSlackInboundSideEffect("thread_buffer");
        await bufferThreadMessage(
          msg.channel,
          msg.thread_ts,
          messageText,
          msg.user,
          msg.ts,
          messageFiles,
          botUserId,
          msg.user_team,
        );

        // Slack feedback: react with the accepted reaction on first buffer, buffered on appends
        const count = getBufferMessageCount(threadKey);
        const event = count === 1 ? "accepted" : "buffered";
        const name = reactionName(event);
        console.log(`[Slack] Additive buffer: ${threadKey} (message #${count}, reaction: ${name})`);
        await ackSlackMessage(client, msg.channel, msg.ts, name, event);

        return; // Don't process further — buffer will flush
      }
    }

    // Route message to agents (use original text for routing to preserve mention/name matching)
    const routingText = msg.text || effectiveText;
    const routingThreadContext = msg.thread_ts
      ? { channelId: msg.channel, threadTs: msg.thread_ts }
      : undefined;
    const routeResult = await dispatchPre(
      "pre.slack.route",
      {
        channelId: msg.channel,
        userId: msg.user,
        text: routingText,
        ...(msg.thread_ts ? { threadTs: msg.thread_ts } : {}),
        botMentioned: botMentioned || isImplicitMention,
        ...(routingThreadContext ? { threadContext: routingThreadContext } : {}),
      },
      {
        // A runtime-invalid target (missing, null, unknown kind) is an extension
        // failure, not a routing input; the built-in router keeps handling the message.
        validateModify: (data) => {
          const parsed = SlackRouteModifySchema.safeParse(data);
          return parsed.success
            ? { success: true, data: parsed.data }
            : { success: false, error: new Error(parsed.error.message) };
        },
      },
    );
    if (routeResult.action === "block") {
      console.info("[Slack] Extension blocked message routing:", scrubSecrets(routeResult.reason));
      return ignoreSlackInbound("extension_blocked");
    }

    let matches: AgentMatch[] | undefined;
    if (routeResult.action === "modify") {
      const { target } = routeResult.data;
      if (target.kind === "agent") {
        const agent = await getAgentById(target.agentId);
        if (agent && isExtensionAgent(agent)) {
          console.warn(
            "[Slack] Extension selected an extension-identity agent. Using the built-in router:",
            scrubSecrets(target.agentId),
          );
        } else if (agent) {
          matches = [{ agent, matchedText: "extension" }];
        } else {
          console.warn(
            "[Slack] Extension selected an unknown agent. Using the built-in router:",
            scrubSecrets(target.agentId),
          );
        }
      } else if (target.kind === "lead") {
        const leadAgent = await getLeadAgent();
        if (leadAgent) {
          matches = [{ agent: leadAgent, matchedText: "extension" }];
        } else {
          console.warn(
            scrubSecrets(
              "[Slack] Extension selected the lead, but no lead exists. Using the built-in router.",
            ),
          );
        }
      } else {
        matches = broadcastMatches(await getAllAgents());
      }
    }
    matches ??= await routeMessage(
      routingText,
      botUserId,
      botMentioned || isImplicitMention,
      routingThreadContext,
    );

    const slack = {
      trigger: "mention" as const,
      messages: [{ ts: msg.ts, userId: msg.user, text: msg.text ?? "" }],
    };

    if (matches.length === 0) {
      if (!botMentioned && !isImplicitMention) return ignoreSlackInbound("not_addressed");

      // Bot was mentioned (or implicitly addressed) but no online agents matched — queue the request
      if (!checkRateLimit(msg.user)) {
        if (!isSlackRenderV2Enabled()) {
          await say({
            text: ":satellite: _You're sending too many requests. Please slow down._",
            thread_ts: msg.thread_ts || msg.ts,
          });
        }
        return ignoreSlackInbound("rate_limited");
      }

      await using inbound = await fetchSlackFiles(client, messageFiles, { transcribe: true });
      const taskText = buildEffectiveText(
        messageText,
        inbound.files,
        inbound.failed,
        inbound.notes,
      );
      const taskDescription = isImplicitMention
        ? taskText
        : extractTaskFromMessage(taskText, botUserId);
      if (!taskDescription) {
        if (!isImplicitMention && !isSlackRenderV2Enabled()) {
          await say({
            text: ":satellite: _Please provide a task description after mentioning an agent._",
            thread_ts: msg.thread_ts || msg.ts,
          });
        }
        return ignoreSlackInbound("empty_task");
      }

      const threadTs = msg.thread_ts || msg.ts;
      const { threadContext, participants: slackParticipants } = await getThreadContext(
        client,
        { ...msg, user: msg.user },
        botUserId,
      );
      const fullTaskDescription = threadContext
        ? `${threadContext}\n\n${taskDescription}`
        : taskDescription;

      const lead = await getLeadAgent();
      const { task, unattached } = await createSlackTaskWithFiles(
        fullTaskDescription,
        {
          agentId: lead?.id,
          routingReason: lead ? "skill" : undefined,
          routingSource: lead ? "engine_default" : undefined,
          source: "slack",
          slackChannelId: msg.channel,
          slackThreadTs: threadTs,
          slackTriggerMessageTs: msg.ts,
          slackUserId: msg.user,
          slackParticipants,
          requestedByUserId,
          contextKey: slackContextKey({ channelId: msg.channel, threadTs }),
        },
        inbound,
        slack,
      );
      await ackSlackMessage(client, msg.channel, msg.ts, reactionName("accepted"), "accepted");
      await notifySlackFileFailures(client, msg.channel, threadTs, unattached);

      if (isSlackRenderV2Enabled()) {
        await ensureSlackThreadPresentation([task.id]);
      } else {
        await say({
          text: ":satellite: _No agents are online right now. Your request has been queued and will be processed when agents come back up._",
          thread_ts: threadTs,
        });
      }
      return;
    }

    // Rate limit check
    if (!checkRateLimit(msg.user)) {
      if (!isSlackRenderV2Enabled()) {
        await say({
          text: ":satellite: _You're sending too many requests. Please slow down._",
          thread_ts: msg.thread_ts || msg.ts,
        });
      }
      return ignoreSlackInbound("rate_limited");
    }

    // Extract task description (the text plus a `[File: …]` line per attachment)
    await using inbound = await fetchSlackFiles(client, messageFiles, { transcribe: true });
    const taskDescription = extractTaskFromMessage(
      buildEffectiveText(messageText, inbound.files, inbound.failed, inbound.notes),
      botUserId,
    );
    if (!taskDescription) {
      if (!isSlackRenderV2Enabled()) {
        await say({
          text: ":satellite: _Please provide a task description after mentioning an agent._",
          thread_ts: msg.thread_ts || msg.ts,
        });
      }
      return ignoreSlackInbound("empty_task");
    }

    // Create tasks for each matched agent
    const threadTs = msg.thread_ts || msg.ts;

    // Fetch thread context if in a thread
    const { threadContext, participants: slackParticipants } = await getThreadContext(
      client,
      { ...msg, user: msg.user },
      botUserId,
    );
    const fullTaskDescription = threadContext
      ? `${threadContext}\n\n${taskDescription}`
      : taskDescription;
    const results: {
      assigned: Array<{ agentName: string; taskId: string }>;
      queued: Array<{ agentName: string; taskId: string }>;
      steered: Array<{ agentName: string; acknowledgement: string }>;
      failed: Array<{ agentName: string; reason: string }>;
    } = { assigned: [], queued: [], steered: [], failed: [] };
    const unattached: SlackFileFailure[] = [];

    for (const match of matches) {
      const agent = await getAgentById(match.agent.id);

      if (!agent) {
        results.failed.push({ agentName: match.agent.name, reason: "not found" });
        continue;
      }

      try {
        const latestTask = await getMostRecentTaskInThread(msg.channel, threadTs);
        if (agent.isLead) {
          // Steering only carries text into the running session; a message with
          // files becomes a follow-up task so the files land as attachments.
          if (msg.thread_ts && inbound.files.length === 0) noteSlackInboundSideEffect("steering");
          const steering =
            msg.thread_ts && inbound.files.length === 0
              ? await requestSlackThreadSteering({
                  channelId: msg.channel,
                  threadTs,
                  message: taskDescription,
                  messageTimestamps: [msg.ts],
                  requestedByUserId,
                  slackUserId: msg.user,
                })
              : null;
          if (steering) {
            // Trust needs the full resolution: an id alone can be an outside
            // sender attributed by email. Unregistered senders skip the lookup.
            const senderSlackId = msg.user;
            await autoShareSteeredSession(steering.task.id, senderSlackId, async () =>
              requestedByUserId
                ? resolveSlackParticipant(client, senderSlackId, {
                    sampleEventType: "message",
                    sampleContext: msg.text ?? "",
                    userTeam: msg.user_team,
                  })
                : undefined,
            );
            await ackSlackMessage(client, msg.channel, msg.ts, reactionName("steered"), "steered");
            results.steered.push({
              agentName: agent.name,
              acknowledgement: formatSlackSteeringAck(steering.result),
            });
            continue;
          }

          const created = await createSlackTaskWithFiles(
            fullTaskDescription,
            {
              agentId: agent.id,
              routingReason: "human_pinned",
              routingSource: "engine_default",
              source: "slack",
              slackChannelId: msg.channel,
              slackThreadTs: threadTs,
              slackTriggerMessageTs: msg.ts,
              slackUserId: msg.user,
              slackParticipants,
              parentTaskId: latestTask?.id,
              // A human message in the thread: never answer it in the latest
              // thread task's structured-output contract.
              inheritParentOutputSchema: false,
              // The sender owns this task; an unregistered one never inherits
              // the parent's requester.
              inheritParentRequester: false,
              requestedByUserId,
              contextKey: slackContextKey({ channelId: msg.channel, threadTs }),
            },
            inbound,
            slack,
          );
          const { task } = created;
          unattached.push(...created.unattached);
          await ackSlackMessage(client, msg.channel, msg.ts, reactionName("accepted"), "accepted");
          results.assigned.push({ agentName: agent.name, taskId: task.id });
          continue;
        }

        // Workers receive tasks as before
        const created = await createSlackTaskWithFiles(
          fullTaskDescription,
          {
            agentId: agent.id,
            routingReason: "human_pinned",
            routingSource: "engine_default",
            source: "slack",
            slackChannelId: msg.channel,
            slackThreadTs: threadTs,
            slackTriggerMessageTs: msg.ts,
            slackUserId: msg.user,
            slackParticipants,
            requestedByUserId,
            contextKey: slackContextKey({ channelId: msg.channel, threadTs }),
          },
          inbound,
          slack,
        );
        const { task } = created;
        unattached.push(...created.unattached);
        await ackSlackMessage(client, msg.channel, msg.ts, reactionName("accepted"), "accepted");

        // Check if agent has an in-progress task in this thread (queued follow-up)
        const agentTasks = await getTasksByAgentId(agent.id);
        const inProgressInThread = agentTasks.find(
          (t) => t.id !== task.id && t.status === "in_progress" && t.slackThreadTs === threadTs,
        );

        if (inProgressInThread) {
          results.queued.push({ agentName: agent.name, taskId: task.id });
        } else {
          results.assigned.push({ agentName: agent.name, taskId: task.id });
        }
      } catch (error) {
        // A policy block is an answered outcome; anything else is a failure the
        // user sees as "could not assign" and the dispatcher must not call success.
        const blocked =
          error instanceof TaskCreationBlockedError || error instanceof SteeringBlockedError;
        if (!blocked) {
          reportSlackInboundFailure("task_creation_error");
        }
        results.failed.push({
          agentName: agent.name,
          reason: blocked ? error.reason : "error",
        });
      }
    }

    if (results.assigned.length + results.queued.length > 0) {
      await notifySlackFileFailures(client, msg.channel, threadTs, unattached);
    }

    // Send consolidated summary as initial tree with Block Kit
    const totalResults = results.assigned.length + results.queued.length + results.failed.length;
    if (totalResults > 0) {
      const successfulTaskIds = [...results.assigned, ...results.queued].map(
        ({ taskId }) => taskId,
      );
      if (isSlackRenderV2Enabled()) {
        if (successfulTaskIds.length > 0) await ensureSlackThreadPresentation(successfulTaskIds);
        // The tree only renders tasks that exist. A blocked or failed assignment must
        // still be answered, or the user gets silence for a policy block.
        if (results.failed.length > 0) {
          const failedLines = results.failed
            .map((f) => `⚠️ Could not assign to: *${f.agentName}* — ${f.reason}`)
            .join("\n");
          await say({
            text: `Could not assign to: ${results.failed.map((f) => f.agentName).join(", ")}`,
            blocks: [{ type: "context", elements: [{ type: "mrkdwn", text: failedLines }] }],
            thread_ts: msg.thread_ts || msg.ts,
          });
        }
      } else {
        // Build initial tree nodes from assignment results
        const initialNodes: TreeNode[] = results.assigned.map(({ agentName, taskId }) => ({
          taskId,
          agentName,
          status: "in_progress" as const,
          children: [],
        }));

        // Add queued tasks
        for (const q of results.queued) {
          initialNodes.push({
            taskId: q.taskId,
            agentName: q.agentName,
            status: "pending" as const,
            children: [],
          });
        }

        const blocks = buildTreeBlocks(initialNodes);

        // Append failed assignment lines as context below the tree
        if (results.failed.length > 0) {
          const failedLines = results.failed
            .map((f) => `⚠️ Could not assign to: *${f.agentName}* — ${f.reason}`)
            .join("\n");
          blocks.push({
            type: "context",
            elements: [{ type: "mrkdwn", text: failedLines }],
          });
        }

        // Build plain-text fallback
        const parts: string[] = [];
        if (results.assigned.length > 0) {
          const names = results.assigned.map((a) => `${a.agentName}`).join(", ");
          parts.push(`Task assigned to: ${names}`);
        }
        if (results.queued.length > 0) {
          const names = results.queued.map((q) => `${q.agentName}`).join(", ");
          parts.push(`Task queued for: ${names}`);
        }
        if (results.failed.length > 0) {
          const names = results.failed.map((f) => `${f.agentName}`).join(", ");
          parts.push(`Could not assign to: ${names}`);
        }

        console.log(
          `[Slack] Posting initial tree message with ${initialNodes.length} node(s)${results.failed.length > 0 ? ` and ${results.failed.length} failed assignment(s)` : ""}`,
        );

        const resp = await say({
          text: parts.join(". "),
          blocks,
          thread_ts: msg.thread_ts || msg.ts,
        });

        // Register the tree message so the watcher can update it in-place
        // (assignment → progress → completion all in one evolving tree message)
        if (resp?.ts) {
          for (const { taskId } of results.assigned) {
            await registerTreeMessage(taskId, msg.channel, threadTs, resp.ts);
          }
          // Also register queued tasks so they appear in the tree when they start
          for (const { taskId } of results.queued) {
            await registerTreeMessage(taskId, msg.channel, threadTs, resp.ts);
          }
        }
      }
    }

    if (!isSlackRenderV2Enabled()) {
      for (const steered of results.steered) {
        await say({
          text: `${steered.acknowledgement} *${steered.agentName}* will receive it.`,
          thread_ts: threadTs,
        });
      }
    }
  });

  // Handle app_mention events specifically
  app.event("app_mention", async ({ event }) => {
    // app_mention is already handled by the message event above
    // but we can add specific behavior here if needed
    console.log(`[Slack] App mentioned in channel ${event.channel}`);
  });

  // External (Slack Connect) channels: leave when the bot joins one, or when a
  // channel the bot is in becomes shared. All no-ops unless
  // SLACK_BLOCK_EXTERNAL_CHANNELS is on.
  app.event("member_joined_channel", async ({ event, client }) => {
    if (!isBlockExternalEnabled()) return ignoreSlackInbound("external_block_disabled");

    if (!cachedBotUserId) {
      try {
        const authResult = await client.auth.test();
        cachedBotUserId = authResult.user_id as string;
        cachedBotId = (authResult.bot_id as string | undefined) ?? null;
      } catch (error) {
        console.error("[Slack] Failed to cache bot user ID:", error);
      }
    }
    if (!cachedBotUserId || event.user !== cachedBotUserId) {
      return ignoreSlackInbound("member_joined_not_bot");
    }

    invalidateChannelExternality(event.channel);
    // Leave only on positive evidence; an unverified channel stays blocked by the guards.
    if ((await getChannelBlockReason(client, event.channel)) !== "external") {
      return ignoreSlackInbound("member_joined_internal");
    }
    await leaveExternalChannel(client, event.channel, "joined");
  });

  app.event("channel_shared", async ({ event, client }) => {
    if (!isBlockExternalEnabled()) return ignoreSlackInbound("external_block_disabled");

    invalidateChannelExternality(event.channel);
    if ((await getChannelBlockReason(client, event.channel)) !== "external") {
      return ignoreSlackInbound("channel_shared_internal");
    }
    await leaveExternalChannel(client, event.channel, "shared");
  });

  app.event("channel_unshared", async ({ event }) => {
    if (!isBlockExternalEnabled()) return ignoreSlackInbound("external_block_disabled");
    invalidateChannelExternality(event.channel);
  });
}
