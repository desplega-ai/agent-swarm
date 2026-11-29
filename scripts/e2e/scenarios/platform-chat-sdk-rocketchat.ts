import { sql } from "../db";
import { asRecord, asRecords, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario } from "../run";
import {
  callTool,
  deleteConfig,
  expectToolError,
  expectToolOk,
  putConfig,
  registerAgent,
  reloadConfig,
} from "./platform-helpers";

// Rocket.Chat through the in-repo Chat SDK adapter: config validation, the Outgoing WebHook
// token check, a mention becoming a chat task, the unmapped sender queue, and a REST reply
// to a loopback instance bound at the deployment's CHAT_SDK_API_URL_OVERRIDES.rocketchat.

const WEBHOOK = "/api/integrations/chat/rocketchat/webhook";
const BOT_USER_ID = "rc-bot-user-id";

export const platformChatSdkRocketchat: Scenario = {
  name: "platform-chat-sdk-rocketchat",
  order: 654,
  async run(ctx) {
    const leadId = await registerAgent(ctx, "rocketchat-lead", { lead: true });
    const lead = await ctx.connectMcp(leadId);
    const token = `rc-token-${crypto.randomUUID()}`;
    const webhookToken = `rc-webhook-${crypto.randomUUID()}`;
    const entry = { token, botUserId: BOT_USER_ID, webhookToken, userName: "swarm" };
    const roomId = `room-${ctx.nonce}`;
    const senderId = `rc-user-${ctx.nonce}`;
    const workerId = await registerAgent(ctx, "rocketchat-worker");
    const worker = await ctx.connectMcp(workerId);
    let bound: Awaited<ReturnType<typeof ctx.connectMcp>> | undefined;
    let foreign: Awaited<ReturnType<typeof ctx.connectMcp>> | undefined;
    const threadId = `rocketchat:${roomId}:root`;
    const stamp = "2026-01-01T12:00:00.000Z";
    const fixture = (id: string, extra: Record<string, unknown> = {}) => ({
      _id: id,
      rid: roomId,
      msg: `fixture ${id}`,
      ts: stamp,
      u: { _id: senderId, username: "tester" },
      ...(id === "root" || id === "room-trigger" ? {} : { tmid: "root" }),
      ...extra,
    });
    const reactions: Array<Record<string, unknown>> = [];
    let botReacted = false;
    let reactionMode = "normal";
    let identityUsername: unknown = "actual-bot";
    let historyMode = "normal";
    const posts: Array<{ authToken: string | null; body: Record<string, unknown> }> = [];
    const origin = asString(
      asRecord(JSON.parse(ctx.sutEnv.CHAT_SDK_API_URL_OVERRIDES ?? "{}")).rocketchat,
      "Rocket.Chat mock origin",
    );
    const mock = Bun.serve({
      hostname: "127.0.0.1",
      port: Number(new URL(origin).port),
      async fetch(request) {
        const url = new URL(request.url);
        const path = url.pathname;
        if (path === "/api/v1/chat.getThreadMessages") {
          if (historyMode === "protected-error")
            return new Response(`protected malformed response ${token}`, {
              headers: { "content-type": "application/json" },
            });
          const offset = Number(url.searchParams.get("offset") ?? 0);
          const page =
            historyMode === "foreign"
              ? [fixture("trigger", { rid: "foreign" })]
              : historyMode === "overflow"
                ? [fixture("trigger"), fixture("other"), fixture("extra")]
                : offset === 0
                  ? [
                      fixture("trigger"),
                      fixture("other", { u: { _id: BOT_USER_ID, username: "actual-bot" } }),
                    ]
                  : [fixture("root")];
          return Response.json({
            success: true,
            messages: page,
            offset: historyMode === "repeat" ? 0 : offset,
            count: page.length,
            total: 3,
          });
        }
        if (path === "/api/v1/chat.getMessage") {
          const id = url.searchParams.get("msgId") ?? "";
          if (id === "missing") return Response.json({ success: false }, { status: 400 });
          return Response.json({
            ...(reactionMode === "bad-message-envelope" ? {} : { success: true }),
            message: fixture(id, {
              ...(id === "wrong-room" ? { rid: "foreign" } : {}),
              ...(id === "wrong-thread" ? { tmid: "foreign" } : {}),
              reactions:
                reactionMode === "null-canonical-bucket"
                  ? { ":eyes:": null }
                  : reactionMode === "null-alias-bucket"
                    ? { eyes: null }
                    : {
                        ":eyes:": {
                          usernames: botReacted ? ["another-user", "actual-bot"] : ["another-user"],
                        },
                      },
            }),
          });
        }
        if (path === "/api/v1/users.info") {
          if (reactionMode === "no-verification")
            return Response.json({ success: false }, { status: 403 });
          return Response.json({
            ...(reactionMode === "bad-identity-envelope" ? {} : { success: true }),
            user: { _id: BOT_USER_ID, username: identityUsername },
          });
        }
        if (path === "/api/v1/chat.react") {
          const body = asRecord(await request.json());
          reactions.push(body);
          expect(
            request.headers.get("x-user-id") === BOT_USER_ID,
            "Setter always acts as adapter bot",
          );
          if (reactionMode !== "other-user" && reactionMode !== "malformed-identity")
            botReacted = body.shouldReact === true;
          if (reactionMode === "disconnect")
            return new Response("protected gateway timeout", { status: 504 });
          if (reactionMode === "refused")
            return Response.json({ success: false, error: `protected-${token}` }, { status: 400 });
          if (reactionMode === "false-success")
            return Response.json({ success: false, error: `protected-${token}` });
          return Response.json({ success: true });
        }
        if (path === "/api/v1/chat.postMessage") {
          const body = asRecord(await request.json());
          posts.push({ authToken: request.headers.get("x-auth-token"), body });
          return Response.json({
            success: true,
            message: {
              _id: `rc-msg-${posts.length}`,
              rid: body.roomId,
              msg: body.text,
              ts: new Date().toISOString(),
              u: { _id: BOT_USER_ID, username: "swarm" },
            },
          });
        }
        return Response.json({ success: false, error: `Unexpected ${path}` }, { status: 404 });
      },
    });
    let configId: string | undefined;
    const webhook = (payload: Record<string, unknown>) =>
      ctx.api("POST", WEBHOOK, {
        apiKey: null,
        headers: { "content-type": "application/json" },
        rawBody: JSON.stringify({
          token: webhookToken,
          message_id: `rc-${crypto.randomUUID()}`,
          timestamp: String(Date.now()),
          channel_id: roomId,
          channel_name: "general",
          user_id: senderId,
          user_name: "tester",
          ...payload,
        }),
      });
    const chatTasks = (text: string) =>
      ctx.db.get<{ n: number }>(
        // A case-sensitive prefix test on both engines (GLOB is SQLite only):
        // 25 = "task:chat-sdk:rocketchat:".length.
        sql`SELECT COUNT(*) AS n FROM agent_tasks WHERE substr("contextKey", 1, 25) = ${"task:chat-sdk:rocketchat:"} AND task LIKE ${`%${text}%`}`,
      )?.n ?? 0;
    try {
      for (const key of ["baseUrl", "apiUrl", "apiBaseUrl"]) {
        const rejected = await ctx.api("PUT", "/api/config", {
          body: {
            scope: "global",
            key: "CHAT_SDK_ADAPTERS",
            value: JSON.stringify({ rocketchat: { ...entry, [key]: "https://other.example" } }),
          },
        });
        expectStatus(rejected, [400], `config rejects rocketchat.${key}`);
      }

      const { userName: _dropped, ...withoutUserName } = entry;
      configId = asString(
        (
          await putConfig(ctx, {
            key: "CHAT_SDK_ADAPTERS",
            value: JSON.stringify({ rocketchat: withoutUserName }),
          })
        ).id,
        "incomplete adapter config id",
      );
      await reloadConfig(ctx);
      const incomplete = asRecords(
        (await ctx.api("GET", "/api/integrations/chat/status")).json,
        "adapters",
      ).find((adapter) => adapter.name === "rocketchat");
      expect(
        incomplete?.health === "incomplete" && String(incomplete.error).includes("userName"),
        "A Rocket.Chat entry without userName is incomplete",
      );

      configId = asString(
        (
          await putConfig(ctx, {
            key: "CHAT_SDK_ADAPTERS",
            value: JSON.stringify({ rocketchat: entry }),
          })
        ).id,
        "adapter config id",
      );
      await reloadConfig(ctx);
      expect(
        await pollUntil(async () => {
          const status = await ctx.api("GET", "/api/integrations/chat/status");
          return (
            asRecords(status.json, "adapters").find((adapter) => adapter.name === "rocketchat")
              ?.health === "ok"
          );
        }, 15_000),
        "The in-repo Rocket.Chat adapter starts against the loopback instance",
      );

      for (const wrong of ["not-the-token", webhookToken.slice(1), ""]) {
        expectStatus(
          await webhook({ token: wrong, text: `@swarm wrong token ${ctx.nonce}` }),
          [401],
          "a wrong webhook token",
        );
      }
      expectStatus(
        await webhook({
          user_id: BOT_USER_ID,
          user_name: "swarm",
          text: `@swarm self ${ctx.nonce}`,
        }),
        [200],
        "the bot's own message",
      );
      // Earlier scenarios may leave another lead online. Pin this fixture's
      // owner rather than assuming getLeadAgent selects the newest lead.
      expectToolOk(
        await callTool(lead, "register-chat-channel", {
          adapter: "rocketchat",
          channelId: roomId,
          agentId: leadId,
        }),
        "pin room fixture owner",
      );
      expectStatus(
        await webhook({ message_id: "room-trigger", text: `@swarm triage ${ctx.nonce}` }),
        [200],
        "a mention with the right token",
      );
      expect(
        await pollUntil(() => chatTasks(`triage ${ctx.nonce}`) === 1, 15_000),
        "A mention becomes one Rocket.Chat chat task",
      );
      expect(
        chatTasks(`wrong token ${ctx.nonce}`) === 0 && chatTasks(`self ${ctx.nonce}`) === 0,
        "Rejected and self messages create no task",
      );
      expect(
        await pollUntil(async () => {
          const unmapped = await ctx.api("GET", "/api/users/unmapped");
          return asRecords(unmapped.json, "unmapped").some(
            (row) => row.kind === "rocketchat" && row.externalId === senderId,
          );
        }, 10_000),
        "The unlinked sender appears in the default unmapped list",
      );
      const roomTask = ctx.db.get<{ id: string }>(
        sql`SELECT id FROM agent_tasks WHERE "mentionMessageId" = ${"room-trigger"} AND "agentId" = ${leadId}`,
      );
      const roomBound = await ctx.connectMcp(leadId, {
        headers: { "X-Source-Task-ID": asString(roomTask?.id, "room task id") },
      });
      try {
        expect(
          asRecord(
            expectToolOk(
              await callTool(roomBound, "chat-read-message", { target: "trigger" }),
              "room trigger",
            ).data.item,
          ).id === "room-trigger",
          "Room-level trigger is fetched exactly",
        );
        expect(
          (await callTool(roomBound, "chat-read-message", { target: "root" })).data.status ===
            "unsupported",
          "A root-level trigger without tmid does not manufacture a thread root",
        );
      } finally {
        await roomBound.close();
      }

      const text = `post ${ctx.nonce}`;
      expectToolOk(
        await callTool(lead, "chat-post", {
          adapter: "rocketchat",
          threadId: `rocketchat:${roomId}`,
          text,
        }),
        "chat-post to Rocket.Chat",
      );
      const sent = posts.find((post) => post.body.text === text);
      expect(
        sent?.authToken === token && sent.body.roomId === roomId,
        "chat-post calls chat.postMessage on the instance with the bot token",
      );

      expectToolOk(
        await callTool(lead, "register-chat-channel", {
          adapter: "rocketchat",
          channelId: roomId,
          agentId: workerId,
        }),
        "route to normal worker",
      );
      expectStatus(
        await webhook({
          message_id: "trigger",
          tmid: "root",
          text: `@swarm !now bounded ${ctx.nonce}`,
        }),
        [200],
        "thread trigger",
      );
      let ownTask: { id: string } | null = null;
      expect(
        await pollUntil(() => {
          ownTask =
            ctx.db.get<{ id: string }>(
              sql`SELECT id FROM agent_tasks WHERE "mentionMessageId" = ${"trigger"} AND "agentId" = ${workerId}`,
            ) ?? null;
          return Boolean(ownTask);
        }, 15_000),
        "Worker receives anchored chat task",
      );
      const taskId = asString(asRecord(ownTask).id, "worker task id");
      bound = await ctx.connectMcp(workerId, { headers: { "X-Source-Task-ID": taskId } });
      foreign = await ctx.connectMcp(leadId, { headers: { "X-Source-Task-ID": taskId } });
      const page = expectToolOk(
        await callTool(bound, "chat-read-thread", { threadId, limit: 2 }),
        "bounded history",
      ).data;
      expect(
        page.nextCursor === "2" && asRecord(page.pagination).status === "more",
        "History exposes cursor",
      );
      expect(
        asRecord(page.completeness).thread === "partial" && asRecord(page.root).included === false,
        "Absent root is not completeness",
      );
      const messages = asRecords(page, "messages");
      expect(
        messages[0]?.userId === senderId &&
          messages[0]?.sentAt === stamp &&
          messages[0]?.botStatus === "unknown" &&
          messages[0]?.isBot === undefined &&
          messages[0]?.isMe === false,
        "Unknown author classification stays unknown",
      );
      expect(messages[1]?.isMe === true, "Bot self identity preserved");
      const last = expectToolOk(
        await callTool(bound, "chat-read-thread", { threadId, limit: 2, cursor: page.nextCursor }),
        "last history page",
      ).data;
      expect(
        asRecord(last.pagination).status === "exhausted" &&
          asRecord(last.completeness).thread === "partial" &&
          asRecord(last.root).included === true,
        "Exhausted continuation is not whole thread",
      );
      expectToolError(
        await callTool(bound, "chat-read-thread", { threadId, cursor: "invalid" }),
        "invalid cursor",
        "cursor",
      );
      for (const mode of ["repeat", "overflow", "foreign"]) {
        historyMode = mode;
        expect(
          (
            await callTool(bound, "chat-read-thread", {
              threadId,
              limit: 2,
              ...(mode === "repeat" ? { cursor: "2" } : {}),
            })
          ).isError,
          `Reject ${mode} page`,
        );
      }
      historyMode = "normal";
      historyMode = "protected-error";
      const protectedError = await callTool(bound, "chat-read-thread", { threadId, limit: 2 });
      expect(
        protectedError.isError && !protectedError.text.includes("protected malformed"),
        "Invalid upstream JSON must not escape through parser errors",
      );
      historyMode = "normal";
      const trigger = expectToolOk(
        await callTool(bound, "chat-read-message", { target: "trigger" }),
        "exact trigger",
      ).data;
      expect(
        asRecord(trigger.item).id === "trigger" && asRecord(trigger.reaction).state === "absent",
        "Another user's eyes do not establish bot reaction",
      );
      const root = expectToolOk(
        await callTool(bound, "chat-read-message", { target: "root" }),
        "exact root",
      ).data;
      expect(asRecord(root.item).id === "root", "Root fetched outside page");
      for (const id of ["wrong-room", "wrong-thread", "missing"]) {
        const denied = await callTool(bound, "chat-read-message", {
          target: "message",
          messageId: id,
        });
        expect(
          denied.isError && !denied.text.includes(`fixture ${id}`),
          `No content leaks for ${id}`,
        );
        if (id === "missing")
          expect(
            denied.data.status === "not_found",
            "Rocket.Chat bare HTTP 400 failure is normalized to not_found",
          );
        const writes = reactions.length;
        expect(
          (
            await callTool(bound, "chat-set-reaction", {
              messageId: id,
              emoji: "eyes",
              state: "present",
            })
          ).isError && reactions.length === writes,
          `No writes to ${id}`,
        );
      }
      expect(
        (
          await callTool(bound, "chat-set-reaction", {
            messageId: "trigger",
            emoji: "custom",
            state: "present",
          })
        ).data.status === "unsupported",
        "Unsupported emoji is explicit",
      );
      for (const tool of ["chat-read-message", "chat-set-reaction"]) {
        const args =
          tool === "chat-read-message"
            ? { target: "message", messageId: "trigger" }
            : { messageId: "trigger", emoji: "eyes", state: "present" };
        expectToolError(
          await callTool(bound, tool, { ...args, threadId: `rocketchat:foreign:root`, taskId }),
          "foreign destination",
          "Permission denied",
        );
      }
      // A foreign source-task header cannot let an unrelated worker borrow the task.
      const attackerId = await registerAgent(ctx, "rocketchat-attacker");
      const attacker = await ctx.connectMcp(attackerId, {
        headers: { "X-Source-Task-ID": taskId },
      });
      try {
        expectToolError(
          await callTool(attacker, "chat-read-message", { target: "trigger", taskId, threadId }),
          "forged task",
          "Permission denied",
        );
      } finally {
        await attacker.close();
        await ctx.api("POST", "/close", { agentId: attackerId, body: {} });
      }
      const before = reactions.length;
      expect(before === 0, "Inbound Rocket.Chat messages do not acquire automatic lifecycle eyes");
      for (let n = 0; n < 2; n++) {
        const set = expectToolOk(
          await callTool(bound, "chat-set-reaction", {
            messageId: "trigger",
            emoji: "eyes",
            state: "present",
          }),
          "eyes present",
        ).data;
        expect(
          set.status === "confirmed" && botReacted,
          "Repeated setter preserves reaction and verifies actual bot",
        );
      }
      expect(
        reactions.slice(before).every((r) => r.shouldReact === true),
        "Never toggle",
      );
      expectToolOk(
        await callTool(bound, "chat-set-reaction", {
          messageId: "trigger",
          emoji: "eyes",
          state: "absent",
        }),
        "eyes absent",
      );
      reactionMode = "other-user";
      expect(
        (
          await callTool(bound, "chat-set-reaction", {
            messageId: "trigger",
            emoji: "eyes",
            state: "present",
          })
        ).data.status === "not_applied",
        "Other user does not confirm setter",
      );
      reactionMode = "no-verification";
      expect(
        (
          await callTool(bound, "chat-set-reaction", {
            messageId: "trigger",
            emoji: "eyes",
            state: "present",
          })
        ).data.status === "unverified",
        "Unavailable verification explicit",
      );
      for (const mode of ["null-canonical-bucket", "null-alias-bucket"]) {
        reactionMode = mode;
        const read = expectToolOk(
          await callTool(bound, "chat-read-message", { target: "trigger" }),
          "read malformed reaction metadata",
        );
        expect(
          asRecord(read.data.reaction).state === "unknown",
          "Null reaction buckets never prove absence",
        );
        for (const state of ["present", "absent"]) {
          const result = await callTool(bound, "chat-set-reaction", {
            messageId: "trigger",
            emoji: "eyes",
            state,
          });
          expect(
            result.isError &&
              result.data.status === "unverified" &&
              result.data.observedState === "unknown",
            "Null bucket cannot confirm either desired state",
          );
        }
      }
      reactionMode = "malformed-identity";
      botReacted = true;
      for (const malformed of [42, true, null, "", "   ", [], {}]) {
        identityUsername = malformed;
        const read = expectToolOk(
          await callTool(bound, "chat-read-message", { target: "trigger" }),
          "read with malformed bot identity",
        );
        expect(
          asRecord(read.data.reaction).state === "unknown",
          "Malformed bot username cannot prove absence",
        );
        for (const state of ["present", "absent"]) {
          const result = await callTool(bound, "chat-set-reaction", {
            messageId: "trigger",
            emoji: "eyes",
            state,
          });
          expect(
            result.isError &&
              result.data.status === "unverified" &&
              result.data.observedState === "unknown" &&
              botReacted,
            "Malformed bot identity cannot confirm either state while eyes remain present",
          );
        }
      }
      identityUsername = "actual-bot";
      reactionMode = "disconnect";
      const count = reactions.length;
      const uncertain = await callTool(bound, "chat-set-reaction", {
        messageId: "trigger",
        emoji: "eyes",
        state: "absent",
      });
      expect(
        uncertain.data.status === "unknown" && reactions.length === count + 1,
        "Potentially successful write is not retried",
      );
      reactionMode = "refused";
      const refused = await callTool(bound, "chat-set-reaction", {
        messageId: "trigger",
        emoji: "eyes",
        state: "present",
      });
      expect(
        refused.data.status === "refused" &&
          !refused.text.includes(token) &&
          !refused.text.includes("protected-"),
        "Refusal has no protected upstream data",
      );
      reactionMode = "normal";
      reactionMode = "bad-message-envelope";
      const malformedRead = await callTool(bound, "chat-read-message", { target: "trigger" });
      expect(
        malformedRead.data.status === "unverifiable" && malformedRead.data.item === undefined,
        "Malformed success envelope cannot establish a verified message",
      );
      reactionMode = "bad-identity-envelope";
      const malformedVerification = await callTool(bound, "chat-set-reaction", {
        messageId: "trigger",
        emoji: "eyes",
        state: "present",
      });
      expect(
        malformedVerification.data.status === "unverified",
        "Malformed identity success cannot confirm a setter",
      );
      reactionMode = "normal";
      expectToolOk(
        await callTool(bound, "chat-reply", { text: `native reply ${ctx.nonce}` }),
        "native reply unchanged",
      );
      expect(
        posts.some((p) => p.body.tmid === "root" && p.body.text === `native reply ${ctx.nonce}`),
        "Reply stays in task thread",
      );
      const sdkDenied = await ctx.api("POST", "/api/mcp-bridge", {
        agentId: workerId,
        headers: { "X-Audit-Source-Task-Id": taskId },
        body: { tool: "chat-read-message", args: { target: "trigger", taskId, threadId } },
      });
      expect(
        asRecord(sdkDenied.json).success === false,
        "SDK arguments do not create task context",
      );
      const sdkReactionDenied = await ctx.api("POST", "/api/mcp-bridge", {
        agentId: workerId,
        headers: { "X-Audit-Source-Task-Id": taskId },
        body: {
          tool: "chat-set-reaction",
          args: { messageId: "trigger", taskId, threadId, emoji: "eyes", state: "present" },
        },
      });
      expect(
        asRecord(sdkReactionDenied.json).status === "refused",
        "Script audit attribution does not authorize a reaction",
      );
      const sdkRead = await ctx.api("POST", "/api/mcp-bridge", {
        agentId: leadId,
        body: {
          tool: "chat-read-message",
          args: { target: "message", messageId: "trigger", threadId },
        },
      });
      expect(asRecord(sdkRead.json).status === "found", "SDK exact read registered");
      const sdkSet = await ctx.api("POST", "/api/mcp-bridge", {
        agentId: leadId,
        body: {
          tool: "chat-set-reaction",
          args: { messageId: "trigger", threadId, emoji: "eyes", state: "present" },
        },
      });
      expect(asRecord(sdkSet.json).status === "confirmed", "SDK setter registered");
      reactionMode = "disconnect";
      const keyedCount = reactions.length;
      const keyed = () =>
        ctx.api("POST", "/api/mcp-bridge", {
          agentId: leadId,
          headers: { "Idempotency-Key": `eyes-uncertain-${ctx.nonce}` },
          body: {
            tool: "chat-set-reaction",
            args: { messageId: "trigger", threadId, emoji: "eyes", state: "present" },
          },
        });
      expect(
        asRecord((await keyed()).json).status === "unknown",
        "Keyed write preserves uncertain status",
      );
      const replay = await keyed();
      expect(
        asRecord(replay.json).status === "unknown" && reactions.length === keyedCount + 1,
        "Keyed uncertain result is retained, not re-executed",
      );
      reactionMode = "normal";
      const recovered = expectToolOk(
        await callTool(bound, "chat-read-message", { target: "trigger" }),
        "recover uncertain result",
      );
      expect(
        asRecord(recovered.data.reaction).state === "present",
        "Recovery reads state without another write",
      );
      reactionMode = "false-success";
      for (const state of ["present", "absent"]) {
        const writesBefore = reactions.length;
        const ambiguous = () =>
          ctx.api("POST", "/api/mcp-bridge", {
            agentId: leadId,
            headers: { "Idempotency-Key": `false-success-${state}-${ctx.nonce}` },
            body: {
              tool: "chat-set-reaction",
              args: { messageId: "trigger", threadId, emoji: "eyes", state },
            },
          });
        const attempted = await ambiguous();
        expect(
          asRecord(attempted.json).status === "unknown" &&
            !attempted.text.includes("protected-") &&
            !attempted.text.includes(token),
          "HTTP 200 false success is uncertain, without protected response data",
        );
        const replayed = await ambiguous();
        expect(
          asRecord(replayed.json).status === "unknown" && reactions.length === writesBefore + 1,
          "False-success setter outcome is retained without repeating the write",
        );
      }
      reactionMode = "normal";
      const roomRoot = await callTool(lead, "chat-read-message", {
        target: "root",
        threadId: `rocketchat:${roomId}`,
      });
      expect(roomRoot.data.status === "unsupported", "Room-level context has no inferred root");
      expectStatus(
        await webhook({
          message_id: "root",
          tmid: "root",
          text: `@swarm !now root trigger ${ctx.nonce}`,
        }),
        [200],
        "root equals trigger fixture",
      );
      let rootTaskId: string | undefined;
      expect(
        await pollUntil(() => {
          rootTaskId = ctx.db.get<{ id: string }>(
            sql`SELECT id FROM agent_tasks WHERE "mentionMessageId" = ${"root"} AND "agentId" = ${workerId}`,
          )?.id;
          return Boolean(rootTaskId);
        }, 15_000),
        "Root-trigger task created",
      );
      const rootBound = await ctx.connectMcp(workerId, {
        headers: { "X-Source-Task-ID": asString(rootTaskId, "root task id") },
      });
      try {
        for (const target of ["trigger", "root"]) {
          expect(
            asRecord(
              expectToolOk(
                await callTool(rootBound, "chat-read-message", { target }),
                "root equals trigger",
              ).data.item,
            ).id === "root",
            "Exact root and trigger coincide only by metadata",
          );
        }
      } finally {
        await rootBound.close();
      }
      for (const tool of ["chat-read-message", "chat-set-reaction"]) {
        const args =
          tool === "chat-read-message"
            ? { target: "message", messageId: "trigger" }
            : { messageId: "trigger", emoji: "eyes", state: "present" };
        expect(
          (await callTool(lead, tool, { ...args, threadId: "telegram:123" })).data.status ===
            "refused",
          "Unavailable adapter refuses before write",
        );
      }
      expectToolOk(
        await callTool(lead, "unregister-chat-channel", {
          adapter: "rocketchat",
          channelId: roomId,
        }),
        "remove worker mapping",
      );
    } finally {
      try {
        await callTool(lead, "unregister-chat-channel", {
          adapter: "rocketchat",
          channelId: roomId,
        });
        if (configId) {
          await deleteConfig(ctx, configId);
          await reloadConfig(ctx);
        }
      } finally {
        await Promise.all([
          lead.close(),
          worker.close(),
          bound?.close(),
          foreign?.close(),
          ctx.api("POST", "/close", { agentId: workerId, body: {} }),
          ctx.api("POST", "/close", { agentId: leadId, body: {} }),
          mock.stop(true),
        ]);
      }
    }
  },
};
