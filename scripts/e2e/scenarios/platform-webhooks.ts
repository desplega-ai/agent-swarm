import { createHmac } from "node:crypto";
import { sql } from "../db";
import { asRecord, asRecords, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import {
  cleanupStack,
  createUser,
  deleteConfig,
  expectWebhookBodyTooLarge,
  hmacSignature,
  putConfig,
  reloadConfig,
} from "./platform-helpers";
import {
  callTool,
  expectToolOk,
  registerLead,
  registerWorker,
  retireAgent,
} from "./platformb-helpers";
import { triggerWorkflow } from "./workflow-helpers";

// Inbound provider webhooks. Every provider is off in the test SUT, so each route must first
// answer its disabled contract (503). The shared secret is then supplied through swarm_config
// (stored values win over the deployment env), the integrations are reloaded, and the real
// signature checks run: missing and wrong signatures are 401, a bad body is 400, a verified
// delivery is handled. Config rows are removed and the 503 contract is asserted again at the end.

const WEBHOOKS = [
  "/api/github/webhook",
  "/api/gitlab/webhook",
  "/api/azure-devops/webhook",
  "/api/bitbucket/webhook",
  "/api/agentmail/webhook",
  "/api/integrations/kapso/webhook",
] as const;

const NOT_CONFIGURED: Record<(typeof WEBHOOKS)[number], string> = {
  "/api/github/webhook": "GitHub integration not configured",
  "/api/gitlab/webhook": "GitLab integration not configured",
  "/api/azure-devops/webhook": "Azure DevOps integration not configured",
  "/api/bitbucket/webhook": "Bitbucket integration not configured",
  "/api/agentmail/webhook": "AgentMail integration not configured",
  "/api/integrations/kapso/webhook": "Kapso integration not configured",
};

/**
 * A GitLab sender with no linked identity is linked by its payload email only when that value
 * is an address an existing user owns: a linked sender may open tasks with a mention, so no
 * user is created for an unknown address. Values GitLab sends for senders without a public
 * email (a redaction marker) are shared by many senders, so they link nobody.
 * A link belongs to one GitLab account id: another account under the same username is unknown.
 */
async function checkGitLabSenders(
  ctx: ScenarioContext,
  token: string,
  allowSender: (username: string) => Promise<void>,
  cancelLater: (taskId: string) => void,
): Promise<void> {
  const note = async (
    id: number,
    username: string,
    email: string,
    text = "a comment with no mention",
    accountId: number | null = id,
  ) => {
    const response = await ctx.api("POST", "/api/gitlab/webhook", {
      apiKey: null,
      headers: { "X-Gitlab-Token": token },
      rawBody: JSON.stringify({
        object_kind: "note",
        event_type: "note",
        user: {
          ...(accountId === null ? {} : { id: accountId }),
          name: `Sender ${username}`,
          username,
          avatar_url: "",
          email,
        },
        project: {
          id: 1,
          name: "app",
          path_with_namespace: "acme/app",
          web_url: "https://gitlab.example.test/acme/app",
          default_branch: "main",
        },
        object_attributes: {
          id: id * 10,
          note: text,
          noteable_type: "MergeRequest",
          noteable_id: 1,
          url: `https://gitlab.example.test/acme/app/-/merge_requests/1#note_${id * 10}`,
          author_id: id,
          type: null,
        },
        merge_request: {
          id: 1,
          iid: id,
          title: "MR",
          description: "",
          state: "opened",
          action: "open",
          source_branch: "feature",
          target_branch: "main",
          url: `https://gitlab.example.test/acme/app/-/merge_requests/${id}`,
          last_commit: null,
          author_id: id,
        },
      }),
    });
    const { taskId } = asRecord(response.json);
    if (typeof taskId === "string") cancelLater(taskId);
    return response;
  };
  const linkedEmail = (username: string) =>
    ctx.db.get<{ email: string | null }>(
      sql`SELECT u.email AS email FROM user_external_ids x JOIN users u ON u.id = x."userId"
       WHERE x.kind = 'gitlab' AND x."externalId" = ${username}`,
    );

  const real = `gl-real-${ctx.nonce}`;
  const { id: realUserId } = await createUser(ctx, "gitlab sender", {
    email: `${real}@example.test`,
  });
  expectStatus(await note(1, real, `${real}@example.test`), [200], "gitlab note, real email");
  expect(
    linkedEmail(real)?.email === `${real}@example.test`,
    "a sender whose email an existing user owns is linked by it",
  );

  const stranger = `gl-stranger-${ctx.nonce}`;
  expectStatus(
    await note(4, stranger, `${stranger}@example.test`),
    [200],
    "gitlab note, unknown email",
  );
  expect(
    linkedEmail(stranger) === null &&
      ctx.db.get(sql`SELECT 1 AS one FROM users WHERE email = ${`${stranger}@example.test`}`) ===
        null,
    "no user is created for an email no user owns",
  );

  // A mention opens a task only for a linked (or allowed) sender.
  const mention = "@swarm.bot please look";
  const strangerMention = await note(5, stranger, `${stranger}@example.test`, mention);
  expectStatus(strangerMention, [200], "gitlab mention, unknown sender");
  expect(
    asRecord(strangerMention.json).created === false,
    "a mention from an unknown sender creates no task",
  );
  for (const [id, text, context] of [
    [6, mention, "please look"],
    [7, "@swarm.bot-two please look", null],
    [8, "@swarmXbot please look", null],
    [9, "@swarm.bot, please look", ", please look"],
    [10, "@swarm.bot: please look", ": please look"],
    [
      11,
      "@SWARM.BOT ask @swarm.bot-two and @swarmXbot to help @swarm.bot",
      "ask @swarm.bot-two and @swarmXbot to help",
    ],
  ] as const) {
    const response = await note(id, real, `${real}@example.test`, text, 1);
    expectStatus(response, [200], `gitlab note: ${text}`);
    const { created, taskId } = asRecord(response.json);
    expect(created === (context !== null), `unexpected task creation for ${text}: ${created}`);
    if (context !== null) {
      const task = ctx.db.get<{ task: string }>(
        sql`SELECT task FROM agent_tasks WHERE id = ${String(taskId)}`,
      );
      expect(
        task?.task.includes(`\nComment:\n${context}\n`) === true,
        `expected comment: ${context}`,
      );
    }
  }

  // A link belongs to one GitLab account, so the username alone does not identify the sender.
  const mentionFrom = async (id: number, username: string, accountId?: number, email = "") => {
    const response = await note(id, username, email, mention, accountId ?? null);
    expectStatus(response, [200], `gitlab mention ${id} by ${username}`);
    const { created, taskId } = asRecord(response.json);
    if (!created) return null;
    return ctx.db.get<{ requester: string | null; task: string }>(
      sql`SELECT "requestedByUserId" AS requester, task FROM agent_tasks WHERE id = ${String(taskId)}`,
    );
  };
  const storedAccount = (username: string) =>
    ctx.db.get<{ accountId: string | null }>(
      sql`SELECT "accountId" FROM user_external_ids WHERE kind = 'gitlab' AND "externalId" = ${username}`,
    )?.accountId;
  const identityPath = (userId: string, username = "") =>
    `/api/users/${userId}/identities${username && `/gitlab/${username}`}`;
  const link = async (userId: string, username: string) =>
    expectStatus(
      await ctx.api("POST", identityPath(userId), {
        body: { kind: "gitlab", externalId: username },
      }),
      [200],
      `link ${username}`,
    );

  expect(
    (await mentionFrom(20, real, 1))?.requester === realUserId,
    "the linked account keeps its link when an event has no email",
  );
  const spare = `gl-spare-${ctx.nonce}@example.test`;
  await createUser(ctx, "gitlab spare", { email: spare });
  expect(
    (await mentionFrom(21, real, 2)) === null && (await mentionFrom(22, real, 2, spare)) === null,
    "another account under a linked username is unknown, with or without a user's email",
  );
  expect(linkedEmail(real)?.email === `${real}@example.test`, "the link stays with its user");
  expect(storedAccount(real) === "1", "an email link stores the sender's account id");

  const byHand = `gl-by-hand-${ctx.nonce}`;
  const { id: byHandUserId } = await createUser(ctx, "gitlab by hand");
  await link(byHandUserId, byHand);
  expect(
    (await mentionFrom(23, byHand))?.requester === byHandUserId && storedAccount(byHand) === null,
    "a link made by username accepts an event without an account id and stores none",
  );
  expect(
    (await mentionFrom(24, byHand, 3))?.requester === byHandUserId && storedAccount(byHand) === "3",
    "a link made by username stores the first account id it sees",
  );
  expect(
    (await mentionFrom(25, byHand, 4)) === null && (await mentionFrom(26, byHand)) === null,
    "after that, another account and an event without an account id are unknown",
  );

  // An allowed sender still opens a task, but not in the name of the linked user.
  await allowSender(byHand);
  const allowed = await mentionFrom(27, byHand, 4);
  expect(
    allowed?.requester === null && allowed.task.includes(`gitlab:${byHand} (unknown user)`),
    "an allowed sender under a username linked to another account is shown as unknown",
  );

  expectStatus(
    await ctx.api("DELETE", identityPath(byHandUserId, byHand)),
    [200],
    `unlink ${byHand}`,
  );
  await link(byHandUserId, byHand);
  expect(
    (await mentionFrom(28, byHand, 4))?.requester === byHandUserId,
    "removing and adding the link again moves the username to the new account",
  );

  // The other account goes first: it would claim a link that lost its id in the merge.
  const { id: mergedUserId } = await createUser(ctx, "gitlab merge target");
  expectStatus(
    await ctx.api("POST", `/api/users/${mergedUserId}/merge`, {
      body: { sourceUserId: byHandUserId },
    }),
    [202],
    `merge the user linked to ${byHand}`,
  );
  expect(
    (await mentionFrom(29, byHand, 3))?.requester === null &&
      (await mentionFrom(30, byHand, 4))?.requester === mergedUserId,
    "a user merge keeps the link with its account: only that account is the merged user",
  );

  const first = `gl-redacted-a-${ctx.nonce}`;
  const second = `gl-redacted-b-${ctx.nonce}`;
  expectStatus(await note(2, first, "[REDACTED]"), [200], "gitlab note, redacted email");
  expectStatus(await note(3, second, "[REDACTED]"), [200], "gitlab note, redacted email");
  expect(
    linkedEmail(first) === null && linkedEmail(second) === null,
    "senders with a redacted email stay unlinked",
  );
  expect(
    ctx.db.get(sql`SELECT 1 AS one FROM users WHERE email = ${"[REDACTED]"}`) === null,
    "no user is created for a redacted email",
  );
}

/** Standard Webhooks / Svix signature headers for an AgentMail delivery. */
function svixHeaders(secret: string, body: string): Record<string, string> {
  const id = `msg_e2e_${Math.random().toString(16).slice(2, 10)}`;
  const timestamp = String(Math.floor(Date.now() / 1000));
  const key = Buffer.from(secret.slice("whsec_".length), "base64");
  const signature = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64");
  return { "svix-id": id, "svix-timestamp": timestamp, "svix-signature": `v1,${signature}` };
}

/**
 * Verified AgentMail deliveries reach task routing. The sender is linked to a user only when
 * AgentMail authenticated it. The sender filter reads the mailbox, not the display name, and
 * lets through authenticated senders only. A follow-up in a thread belongs to its own sender.
 */
async function checkAgentMailSenders(
  ctx: ScenarioContext,
  secret: string,
  domain: string,
  clearSenderFilter: () => Promise<void>,
): Promise<void> {
  const boss = await ctx.api("POST", "/api/users", {
    body: { name: `Boss ${ctx.nonce}`, email: `boss@${domain}`, role: "admin" },
  });
  expectStatus(boss, [200], "create the user the mail names");
  const bossId = String(asRecord(asRecord(boss.json).user).id);
  const leadId = await registerLead(ctx, `e2e-agentmail-lead-${ctx.nonce}`);
  try {
    const deliver = async (
      eventType: string,
      from: string | string[],
      subject: string,
      labels = eventType.endsWith(".unauthenticated") ? ["unauthenticated"] : [],
      thread = subject,
    ) => {
      const body = JSON.stringify({
        event_type: eventType,
        event_id: `evt_${subject}`,
        message: {
          inbox_id: `inb_${ctx.nonce}`,
          thread_id: `thr_${thread}`,
          message_id: `msg_${subject}`,
          from_: Array.isArray(from) ? from : [from],
          to: [`inb_${ctx.nonce}@agentmail.to`],
          labels,
          subject,
          text: "hello",
        },
      });
      const response = await ctx.api("POST", "/api/agentmail/webhook", {
        apiKey: null,
        rawBody: body,
        headers: svixHeaders(secret, body),
      });
      expectStatus(response, [200], `agentmail ${subject}`);
    };
    const taskFor = (subject: string) =>
      ctx.db.get<{ requestedByUserId: string | null; task: string }>(
        sql`SELECT "requestedByUserId", task FROM agent_tasks WHERE task LIKE ${`%Subject: ${subject}%`}`,
      );
    const waitForTask = async (subject: string) => {
      expect(
        await pollUntil(() => taskFor(subject) !== null, 10_000),
        `a task for ${subject} never appeared`,
      );
      return taskFor(subject);
    };
    const merges = () =>
      ctx.db.query(
        sql`SELECT 1 FROM user_identity_events WHERE "userId" = ${bossId} AND "eventType" = ${"auto_merge"}`,
      ).length;

    // The mailbox is the trailing <...>; an address inside the display name is ignored.
    const quoted = `quoted-${ctx.nonce}`;
    await deliver("message.received", `"Boss <boss@${domain}>" <other@elsewhere.test>`, quoted);
    // Only the first From entry is the sender; a later allowed entry does not let it through.
    const second = `second-${ctx.nonce}`;
    await deliver(
      "message.received",
      ["Other <other@elsewhere.test>", `Boss <boss@${domain}>`],
      second,
    );
    // The filter needs an authenticated sender; the event type or the label says it is not one.
    const byType = `by-type-${ctx.nonce}`;
    await deliver("message.received.unauthenticated", `Boss <boss@${domain}>`, byType, []);
    const byLabel = `by-label-${ctx.nonce}`;
    await deliver("message.received", `Boss <boss@${domain}>`, byLabel, ["unauthenticated"]);
    const signed = `signed-${ctx.nonce}`;
    await deliver("message.received", `Boss <boss@${domain}>`, signed);
    expect((await waitForTask(signed))?.requestedByUserId === bossId, "signed mail is linked");
    expect(merges() === 1, `signed mail links the user once, got ${merges()}`);
    expect(taskFor(quoted) === null, "the sender filter reads the mailbox, not the display name");
    expect(taskFor(second) === null, "the sender filter reads the first From entry only");
    expect(taskFor(byType) === null, "the sender filter drops an unauthenticated event type");
    expect(taskFor(byLabel) === null, "the sender filter drops an unauthenticated label");

    // With no sender filter, a sender AgentMail could not authenticate reaches the lead, unlinked.
    await clearSenderFilter();
    const unsigned = `unsigned-${ctx.nonce}`;
    await deliver("message.received.unauthenticated", `Boss <boss@${domain}>`, unsigned);
    const task = await waitForTask(unsigned);
    expect(task?.requestedByUserId === null, "unauthenticated mail is not linked to a user");
    expect(
      task?.task.includes(`From: email:boss@${domain} (unknown user)`) === true,
      `unauthenticated mail shows the address as unknown, got ${task?.task}`,
    );
    expect(merges() === 1, `unauthenticated mail adds no identity event, got ${merges()}`);

    // Follow-ups in the thread of the signed mail, whose first task belongs to the boss.
    const fromBoss = (subject: string) =>
      deliver("message.received", `Boss <boss@${domain}>`, `${subject}-${ctx.nonce}`, [], signed);
    const fromStranger = (subject: string) =>
      deliver(
        "message.received.unauthenticated",
        "Stranger <stranger@elsewhere.test>",
        `${subject}-${ctx.nonce}`,
        ["unauthenticated"],
        signed,
      );
    const newestInThread = () =>
      ctx.db.get<{
        id: string;
        taskType: string;
        parentTaskId: string | null;
        requestedByUserId: string | null;
        slackUserId: string | null;
        task: string;
      }>(
        sql`SELECT id, "taskType", "parentTaskId", "requestedByUserId", "slackUserId", task FROM agent_tasks WHERE "agentmailThreadId" = ${`thr_${signed}`} ORDER BY "createdAt" DESC LIMIT 1`,
      );
    const waitForReplyTo = async (parentId: string | undefined, label: string) => {
      const isReply = () => {
        const newest = newestInThread();
        return newest?.taskType === "agentmail-reply" && newest.parentTaskId === parentId;
      };
      expect(await pollUntil(isReply, 10_000), `${label}: the follow-up task never appeared`);
      const reply = newestInThread();
      expect(reply !== null, `${label}: the follow-up task is gone`);
      return reply;
    };

    // The earlier task is still open, so the replies are buffered into one follow-up.
    const original = newestInThread();
    await fromBoss("mixed-boss");
    await fromStranger("mixed-stranger");
    const mixed = await waitForReplyTo(original?.id, "replies from two senders");
    expect(mixed.task.includes("[2 buffered message(s)]"), "both replies share one follow-up");
    expect(mixed.requestedByUserId === null, "replies from two senders have no one requester");
    expect(
      mixed.task.includes(`email:boss@${domain}`) &&
        mixed.task.includes("email:stranger@elsewhere.test (unknown user)"),
      `the follow-up names both senders, got ${mixed.task}`,
    );
    await fromBoss("same-1");
    await fromBoss("same-2");
    const same = await waitForReplyTo(mixed.id, "replies from one sender");
    expect(same.task.includes("[2 buffered message(s)]"), "one sender's replies are buffered");
    expect(same.requestedByUserId === bossId, "replies from one sender belong to that sender");

    // The earlier task is closed, so the reply becomes its own follow-up at once.
    const lead = await ctx.connectMcp(leadId);
    try {
      const delegated = expectToolOk(
        await callTool(lead, "send-task", {
          task: `delegated from mail ${ctx.nonce}`,
          parentTaskId: same.id,
          slackUserId: `U${ctx.nonce}`,
        }),
        "delegate from the mail task",
      );
      const childId = String(asRecord(delegated.data.task).id);
      expectStatus(
        await ctx.api("POST", `/api/tasks/${childId}/cancel`, { body: {} }),
        [200],
        "cancel the delegated task",
      );
      const child = newestInThread();
      expect(
        child?.id === childId && child.requestedByUserId === bossId && child.slackUserId !== null,
        "the delegated task carries the boss as requester",
      );
      await fromStranger("direct");
      const direct = await waitForReplyTo(childId, "a reply to a closed task");
      expect(
        direct.requestedByUserId === null && direct.slackUserId === null,
        "a reply from an unauthenticated sender has no requester",
      );
    } finally {
      await lead.close();
    }
  } finally {
    await retireAgent(ctx, leadId);
  }
}

/**
 * A mention on an entity with an open task opens a follow-up task under it. The follow-up
 * belongs to the person who wrote the mention: an accepted sender with no linked user leaves
 * it without a requester, whoever asked for the open task.
 */
async function checkMentionFollowUps(
  ctx: ScenarioContext,
  secret: (name: string) => string,
  guest: string,
  azureCommentEvent: string,
): Promise<void> {
  const owner = `followup-owner-${ctx.nonce}`;
  const kinds = ["github", "gitlab", "bitbucket", "azure-devops"];
  const ownerUser = await createUser(ctx, "mention owner", {
    identities: kinds.map((kind) => ({ kind, externalId: owner })),
  });
  const opened: string[] = [];
  const deliver = async (
    provider: string,
    body: Record<string, unknown>,
    headers: (raw: string) => Record<string, string>,
  ) => {
    const raw = JSON.stringify(body);
    const response = await ctx.api("POST", `/api/${provider}/webhook`, {
      apiKey: null,
      rawBody: raw,
      headers: headers(raw),
    });
    expectStatus(response, [200], `${provider} mention`);
    const { created, taskId } = asRecord(response.json);
    expect(created === true, `${provider}: the mention opens a task, got ${response.text}`);
    opened.push(String(taskId));
    return String(taskId);
  };
  const azureAuth = () => ({
    Authorization: `Basic ${Buffer.from(`hook:${secret("azure")}`).toString("base64")}`,
  });

  let id = 8_000_000;
  const entity = 4_242;
  const mentions: Record<string, (sender: string) => Promise<string>> = {
    "gitlab merge request": (sender) => {
      const noteId = id++;
      const url = `https://gitlab.example.test/acme/app/-/merge_requests/${entity}`;
      return deliver(
        "gitlab",
        {
          object_kind: "note",
          event_type: "note",
          user: { id: 1, name: sender, username: sender, avatar_url: "", email: "" },
          project: {
            id: 1,
            name: "app",
            path_with_namespace: "acme/app",
            web_url: "https://gitlab.example.test/acme/app",
            default_branch: "main",
          },
          object_attributes: {
            id: noteId,
            note: "@swarm.bot please look",
            noteable_type: "MergeRequest",
            noteable_id: entity,
            url: `${url}#note_${noteId}`,
            author_id: 1,
            type: null,
          },
          merge_request: { id: entity, iid: entity, title: "MR", state: "opened", url },
        },
        () => ({ "X-Gitlab-Token": secret("gitlab") }),
      );
    },
    "bitbucket pull request": (sender) => {
      const account = { type: "user", display_name: sender, account_id: sender };
      return deliver(
        "bitbucket",
        {
          actor: account,
          repository: { full_name: "acme/app", name: "app", uuid: `{repo-${ctx.nonce}}` },
          pullrequest: { id: entity, title: "PR", description: "", author: account },
          comment: { id: id++, content: { raw: "@swarm.bot please look" }, user: account },
        },
        (raw) => ({
          "X-Event-Key": "pullrequest:comment_created",
          "X-Hub-Signature": hmacSignature(secret("bitbucket"), raw),
        }),
      );
    },
    "azure devops pull request": (sender) => {
      const event = JSON.parse(azureCommentEvent);
      event.id = `comment-followup-${id}`;
      event.resource.comment.id = id++;
      event.resource.comment.author = { id: sender, displayName: sender, uniqueName: sender };
      event.resource.pullRequest.pullRequestId = entity;
      return deliver("azure-devops", event, azureAuth);
    },
    "azure devops work item": (sender) =>
      deliver(
        "azure-devops",
        {
          id: `work-item-followup-${id}`,
          eventType: "workitem.commented",
          publisherId: "tfs",
          resource: {
            id: entity,
            rev: 2,
            fields: {
              "System.TeamProject": "project",
              "System.WorkItemType": "Task",
              "System.State": "To Do",
              "System.Title": `Work item ${ctx.nonce}`,
              "System.ChangedBy": `${sender} <${sender}>`,
              "System.History": "<div>@swarm.azure.bot please look</div>",
            },
            commentVersionRef: { commentId: id++, version: 1 },
            url: `https://dev.azure.com/example/_apis/wit/workItems/${entity}`,
          },
          resourceContainers: {
            account: { id: "account", baseUrl: "https://dev.azure.com/example" },
          },
        },
        azureAuth,
      ),
    "github issue": (sender) => {
      const url = `https://github.com/e2e/repo/issues/${entity}`;
      const repo = `e2e/repo-${ctx.nonce}`;
      const commentId = id++;
      return deliver(
        "github",
        {
          action: "created",
          comment: {
            id: commentId,
            body: `@${ctx.sutEnv.GITHUB_BOT_NAME || "agent-swarm-bot"} please look`,
            html_url: `${url}#issuecomment-${commentId}`,
            user: { login: sender },
            author_association: "COLLABORATOR",
          },
          issue: { number: entity, title: "e2e", html_url: url },
          repository: { full_name: repo, html_url: `https://github.com/${repo}` },
          sender: { login: sender },
        },
        (raw) => ({
          "X-GitHub-Event": "issue_comment",
          "X-Hub-Signature-256": hmacSignature(secret("github"), raw),
        }),
      );
    },
  };
  const taskOf = (taskId: string) =>
    ctx.db.get<{
      parentTaskId: string | null;
      requestedByUserId: string | null;
      slackUserId: string | null;
    }>(
      sql`SELECT "parentTaskId", "requestedByUserId", "slackUserId" FROM agent_tasks WHERE id = ${taskId}`,
    );

  // GitHub continues an open task only on the lead that holds it.
  const leadId = await registerLead(ctx, `e2e-mention-lead-${ctx.nonce}`);
  try {
    for (const [label, mention] of Object.entries(mentions)) {
      const first = await mention(owner);
      expect(taskOf(first)?.requestedByUserId === ownerUser.id, `${label}: the owner asked first`);
      const followUp = taskOf(await mention(guest));
      expect(followUp?.parentTaskId === first, `${label}: the mention continues the open task`);
      expect(
        followUp?.requestedByUserId === null,
        `${label}: a sender with no linked user leaves no requester, got ${followUp?.requestedByUserId}`,
      );
      const again = taskOf(await mention(owner));
      expect(again?.parentTaskId !== null, `${label}: the owner's next mention is a follow-up`);
      expect(again?.requestedByUserId === ownerUser.id, `${label}: a linked sender is kept`);
      for (const taskId of opened) {
        await ctx.api("POST", `/api/tasks/${taskId}/cancel`, { body: {} });
      }
    }

    // The Slack user of the open task names a requester too, so it is not carried over either.
    const first = await mentions["github issue"]!(owner);
    const lead = await ctx.connectMcp(leadId);
    try {
      const delegated = expectToolOk(
        await callTool(lead, "send-task", {
          task: `delegated from a mention ${ctx.nonce}`,
          parentTaskId: first,
          slackUserId: `U${ctx.nonce}`,
        }),
        "delegate from the mention task",
      );
      const childId = String(asRecord(delegated.data.task).id);
      opened.push(childId);
      expect(taskOf(childId)?.slackUserId === `U${ctx.nonce}`, "the open task has a Slack user");
      await ctx.api("POST", `/api/tasks/${first}/cancel`, { body: {} });
      const followUp = taskOf(await mentions["github issue"]!(guest));
      expect(followUp?.parentTaskId === childId, "the mention continues the delegated task");
      expect(
        followUp?.requestedByUserId === null && followUp.slackUserId === null,
        "a sender with no linked user takes neither requester field of the open task",
      );
    } finally {
      await lead.close();
    }
  } finally {
    for (const taskId of opened) {
      await ctx.api("POST", `/api/tasks/${taskId}/cancel`, { body: {} }).catch(() => undefined);
    }
    await retireAgent(ctx, leadId);
  }
}

async function expectDisabled(ctx: ScenarioContext, label: string) {
  for (const path of WEBHOOKS) {
    const response = await ctx.api("POST", path, { apiKey: null, body: { ping: label } });
    expectStatus(response, [503], `${label}: ${path}`);
    expect(
      asRecord(response.json).error === NOT_CONFIGURED[path],
      `${label}: ${path} says it is not configured, got ${response.text}`,
    );
  }
}

export const platformWebhooks: Scenario = {
  name: "platform-webhooks",
  order: 644,
  async run(ctx) {
    const cleanup = cleanupStack(ctx);
    const secret = (name: string) => `e2e-${name}-${ctx.nonce}`;
    const rows: string[] = [];
    const set = async (key: string, value: string, isSecret = false) => {
      const row = await putConfig(ctx, { key, value, isSecret });
      rows.push(String(row.id));
      cleanup.add(`delete ${key}`, async () => {
        await ctx.api("DELETE", `/api/config/${String(row.id)}`);
      });
    };
    try {
      // Webhook receivers authenticate with the provider's signature, not the swarm key.
      await expectDisabled(ctx, "before configuring");

      // Worker GitHub App tokens: only a registered agent may ask, and with no App
      // installation configured the answer is 404 so workers keep GITHUB_TOKEN.
      const tokenPath = "/api/github/installation-token";
      expectStatus(
        await ctx.api("POST", tokenPath, { apiKey: null, body: {} }),
        [401],
        "installation-token without a key",
      );
      expectStatus(
        await ctx.api("POST", tokenPath, { body: {} }),
        [403],
        "installation-token without an agent",
      );
      const workerId = await registerWorker(ctx, `e2e-gh-token-${ctx.nonce}`);
      const unconfigured = await ctx.api("POST", tokenPath, { agentId: workerId, body: {} });
      expectStatus(unconfigured, [404], "installation-token with no App installation");
      expect(
        asRecord(unconfigured.json).error === "GitHub App worker auth is not configured",
        `installation-token says it is not configured, got ${unconfigured.text}`,
      );

      const agentmailSecret = `whsec_${Buffer.from(`e2e-agentmail-secret-${ctx.nonce}`).toString("base64")}`;
      await set("GITLAB_WEBHOOK_SECRET", secret("gitlab"), true);
      await set("GITLAB_BOT_NAME", "swarm.bot");
      await set("AZURE_DEVOPS_BOT_NAME", "swarm.azure.bot");
      const guest = `followup-guest-${ctx.nonce}`;
      await set("GITLAB_ALLOWED_SENDERS", guest);
      await set("BITBUCKET_ALLOWED_SENDERS", guest);
      await set("BITBUCKET_BOT_NAME", "swarm.bot");
      await set("AZURE_DEVOPS_ALLOWED_ACTORS", `azure-e2e-${ctx.nonce},${guest}`);
      await set("BITBUCKET_WEBHOOK_SECRET", secret("bitbucket"), true);
      await set("AZURE_DEVOPS_WEBHOOK_SECRET", secret("azure"), true);
      await set("GITHUB_DISABLE", "false");
      await set("GITHUB_WEBHOOK_SECRET", secret("github"), true);
      await set("AGENTMAIL_DISABLE", "false");
      await set("AGENTMAIL_WEBHOOK_SECRET", agentmailSecret, true);
      const mailDomain = `corp-${ctx.nonce}.test`;
      await set("AGENTMAIL_SENDER_DOMAIN_FILTER", mailDomain);
      await set("KAPSO_WEBHOOK_HMAC_SECRET", secret("kapso"), true);
      const reloaded = await reloadConfig(ctx);
      const reinitialized = reloaded.integrationsReinitialized as string[];
      for (const name of ["github", "gitlab", "azure-devops", "bitbucket", "agentmail"]) {
        expect(reinitialized.includes(name), `reload re-initializes ${name}, got ${reinitialized}`);
      }

      // ── GitHub ─────────────────────────────────────────────────────────────
      const ping = JSON.stringify({ zen: "keep it logically awesome" });
      const github = (body: string, headers: Record<string, string>) =>
        ctx.api("POST", "/api/github/webhook", { apiKey: null, rawBody: body, headers });
      const githubSig = (body: string) => hmacSignature(secret("github"), body);
      const noSignature = await github(ping, { "X-GitHub-Event": "ping" });
      expectStatus(noSignature, [401], "github without a signature");
      expect(
        asRecord(noSignature.json).error === "Invalid signature",
        "github says the signature is invalid",
      );
      expectStatus(
        await github(ping, { "X-GitHub-Event": "ping", "X-Hub-Signature-256": "sha256=deadbeef" }),
        [401],
        "github with a wrong signature",
      );
      expectStatus(
        await github(ping, {
          "X-GitHub-Event": "ping",
          "X-Hub-Signature-256": hmacSignature("another-secret", ping),
        }),
        [401],
        "github signed with another secret",
      );
      const pong = await github(ping, {
        "X-GitHub-Event": "ping",
        "X-Hub-Signature-256": githubSig(ping),
      });
      expectStatus(pong, [200], "github ping");
      expect(asRecord(pong.json).message === "pong", "a verified ping answers pong");
      const badJson = "not json";
      expectStatus(
        await github(badJson, {
          // A handled event: unhandled ones are acked before the body is read.
          "X-GitHub-Event": "pull_request",
          "X-Hub-Signature-256": githubSig(badJson),
        }),
        [400],
        "github with a signed non-json body",
      );
      const star = JSON.stringify({ action: "created" });
      const ignored = await github(star, {
        "X-GitHub-Event": "star",
        "X-Hub-Signature-256": githubSig(star),
      });
      expectStatus(ignored, [200], "github with an unhandled event");
      expect(asRecord(ignored.json).created === false, "an unhandled event creates no task");

      // A dismissed login is not recorded again and stays untrusted: dismissing links nothing.
      const botName = ctx.sutEnv.GITHUB_BOT_NAME || "agent-swarm-bot";
      let commentId = 7_000_000;
      const mention = async (login: string, association: string) => {
        const id = commentId++;
        const body = JSON.stringify({
          action: "created",
          comment: {
            id,
            body: `@${botName} take a look ${ctx.nonce}`,
            html_url: `https://github.com/e2e/repo/issues/1#issuecomment-${id}`,
            user: { login },
            author_association: association,
          },
          issue: { number: 1, title: "e2e", html_url: "https://github.com/e2e/repo/issues/1" },
          repository: {
            full_name: `e2e/repo-${ctx.nonce}`,
            html_url: "https://github.com/e2e/repo",
          },
          sender: { login },
        });
        const response = await github(body, {
          "X-GitHub-Event": "issue_comment",
          "X-Hub-Signature-256": githubSig(body),
        });
        expectStatus(response, [200], `issue_comment from ${login}`);
        const { created, taskId } = asRecord(response.json);
        if (typeof taskId === "string") {
          cleanup.add(`cancel ${taskId}`, async () => {
            await ctx.api("POST", `/api/tasks/${taskId}/cancel`, { body: {} });
          });
        }
        return created === true;
      };
      const trackedMeta = async (login: string) =>
        (await ctx.api("GET", `/api/kv/_/integration:unmapped:github/${login}:meta`)).status ===
        200;
      const dismissedLogin = `gh-dismissed-${ctx.nonce}`;
      const strangerLogin = `gh-stranger-${ctx.nonce}`;
      const memberLogin = `gh-member-${ctx.nonce}`;
      expectStatus(
        await ctx.api("POST", "/api/users/unmapped/dismiss", {
          body: { identities: [{ kind: "github", externalId: dismissedLogin }] },
        }),
        [200],
        "dismiss a github login",
      );
      cleanup.add("undo the github dismissal", async () => {
        await ctx.api(
          "DELETE",
          `/api/kv/_/integration:unmapped-dismissed:github/${dismissedLogin}`,
        );
      });
      expect(!(await mention(dismissedLogin, "NONE")), "a dismissed login opens no task");
      expect(!(await trackedMeta(dismissedLogin)), "the tracker skips a dismissed login");
      expect(
        ctx.db.get(
          sql`SELECT 1 AS one FROM user_external_ids WHERE kind = 'github' AND "externalId" = ${dismissedLogin}`,
        ) === null,
        "a dismissed login is linked to no user",
      );
      // Controls: the same comment from an unknown login is tracked, and from a member opens a task.
      expect(!(await mention(strangerLogin, "NONE")), "an unknown login opens no task");
      expect(await trackedMeta(strangerLogin), "the tracker records an unknown login");
      expect(await mention(memberLogin, "MEMBER"), "a repo member's mention opens a task");
      // The tracker keeps GitHub App logins; the queue hides `[bot]` unless asked.
      const botLogin = `gh-app-${ctx.nonce}[bot]`;
      expect(!(await mention(botLogin, "NONE")), "a bot login opens no task");
      const githubQueue = async (query: string) =>
        asRecords(
          (await ctx.api("GET", `/api/users/unmapped?kind=github&limit=1000${query}`)).json,
          "unmapped",
        ).map((row) => row.externalId);
      expect(
        !(await githubQueue("")).includes(botLogin) &&
          (await githubQueue("")).includes(strangerLogin),
        "the queue hides a [bot] login by default",
      );
      expect(
        (await githubQueue("&includeBots=true")).includes(botLogin),
        "includeBots=true lists the [bot] login",
      );
      // The kv API rejects "[" in keys, so park the bot row on the ignore list instead.
      expectStatus(
        await ctx.api("POST", "/api/users/unmapped/dismiss", {
          body: { identities: [{ kind: "github", externalId: botLogin }] },
        }),
        [200],
        "dismiss the bot login",
      );

      // A review request on a head that a posting `pr-review` run already covers opens no lead
      // task. The handler matches the run itself, which exists before the run's review task.
      const reviewRepo = `e2e/review-${ctx.nonce}`;
      const head = (fill: string) => fill.repeat(40);
      const reviewWorkflow = await ctx.api("POST", "/api/workflows", {
        body: {
          name: "pr-review",
          definition: {
            nodes: [{ id: "hold", type: "wait", config: { mode: "time", durationMs: 600_000 } }],
          },
        },
      });
      expectStatus(reviewWorkflow, [201], "create the pr-review workflow");
      const reviewWorkflowId = String(asRecord(reviewWorkflow.json).id);
      cleanup.add("delete the pr-review workflow", async () => {
        await ctx.api("DELETE", `/api/workflows/${reviewWorkflowId}`);
      });
      const reviewRun = async (pr: number, sha: string, extra: Record<string, unknown>) => {
        const { runId } = await triggerWorkflow(ctx, reviewWorkflowId, {
          repo: reviewRepo,
          pr,
          sha,
          ...extra,
        });
        cleanup.add(`cancel run ${runId}`, async () => {
          await ctx.api("POST", `/api/workflow-runs/${runId}/cancel`, { body: {} });
        });
        return runId;
      };
      const requestReview = async (prNumber: number, sha: string) => {
        const body = JSON.stringify({
          action: "review_requested",
          pull_request: {
            number: prNumber,
            title: "e2e review",
            body: null,
            html_url: `https://github.com/${reviewRepo}/pull/${prNumber}`,
            user: { login: memberLogin },
            head: { ref: "feature", sha },
            base: { ref: "main" },
          },
          requested_reviewer: { login: botName, id: 1 },
          repository: { full_name: reviewRepo, html_url: `https://github.com/${reviewRepo}` },
          sender: { login: memberLogin },
        });
        const response = await github(body, {
          "X-GitHub-Event": "pull_request",
          "X-Hub-Signature-256": githubSig(body),
        });
        expectStatus(response, [200], `review_requested on #${prNumber}`);
        const { created, taskId } = asRecord(response.json);
        if (typeof taskId === "string") {
          cleanup.add(`cancel ${taskId}`, async () => {
            await ctx.api("POST", `/api/tasks/${taskId}/cancel`, { body: {} });
          });
        }
        return created === true;
      };
      await reviewRun(2, head("a"), { sideEffects: true });
      expect(
        !(await requestReview(2, head("a"))),
        "a request on a head under review opens no task",
      );
      await reviewRun(4, head("a"), { sideEffects: true });
      await reviewRun(5, head("c"), {});
      const finished = await reviewRun(6, head("d"), { sideEffects: true });
      expectStatus(
        await ctx.api("POST", `/api/workflow-runs/${finished}/cancel`, { body: {} }),
        [200],
        "end the review run of #6",
      );
      // A request with no run waits 7 s for one, so send these together.
      const [otherPr, newHead, silentRun, endedRun, lateRun] = await Promise.all([
        requestReview(3, head("a")),
        requestReview(4, head("b")),
        requestReview(5, head("c")),
        requestReview(6, head("d")),
        requestReview(7, head("e")),
        Bun.sleep(1_500).then(() => reviewRun(7, head("e"), { sideEffects: true })),
      ]);
      expect(otherPr, "a run on #2 does not cover #3 at the same head");
      expect(newHead, "a request on a new head opens a task");
      expect(silentRun, "a run that posts nothing does not cover #5");
      expect(endedRun, "a request after the run ended opens a task");
      expect(!lateRun, "a run that starts during the wait covers #7");

      for (const login of [strangerLogin, memberLogin]) {
        await ctx.api("DELETE", `/api/kv/_/integration:unmapped:github/${login}:meta`);
        await ctx.api("DELETE", `/api/kv/_/integration:unmapped:github/${login}:count`);
      }

      // ── GitLab ─────────────────────────────────────────────────────────────
      const push = JSON.stringify({ object_kind: "push" });
      const gitlab = (body: string, token?: string) =>
        ctx.api("POST", "/api/gitlab/webhook", {
          apiKey: null,
          rawBody: body,
          headers: token === undefined ? {} : { "X-Gitlab-Token": token },
        });
      const noToken = await gitlab(push);
      expectStatus(noToken, [401], "gitlab without a token");
      expect(asRecord(noToken.json).error === "Invalid token", "gitlab says the token is invalid");
      expectStatus(await gitlab(push, "wrong-token"), [401], "gitlab with a wrong token");
      expectStatus(
        await gitlab(push, secret("gitlab").slice(0, -1)),
        [401],
        "gitlab with a truncated token",
      );
      const gitlabOk = await gitlab(push, secret("gitlab"));
      expectStatus(gitlabOk, [200], "gitlab with the right token");
      expect(
        asRecord(gitlabOk.json).created === false,
        "an unhandled gitlab event creates no task",
      );
      expectStatus(
        await gitlab("not json", secret("gitlab")),
        [400],
        "gitlab with a non-json body",
      );
      await checkGitLabSenders(
        ctx,
        secret("gitlab"),
        async (username) => {
          await putConfig(ctx, {
            key: "GITLAB_ALLOWED_SENDERS",
            value: `${guest},${username}`,
          });
          await reloadConfig(ctx);
        },
        (taskId) =>
          cleanup.add(`cancel ${taskId}`, async () => {
            await ctx.api("POST", `/api/tasks/${taskId}/cancel`, { body: {} });
          }),
      );

      // ── Azure DevOps ───────────────────────────────────────────────────────
      const hook = JSON.stringify({ eventType: "build.complete" });
      const basic = (password: string) =>
        `Basic ${Buffer.from(`hook:${password}`).toString("base64")}`;
      const azure = (body: string, authorization?: string) =>
        ctx.api("POST", "/api/azure-devops/webhook", {
          apiKey: null,
          rawBody: body,
          headers: authorization === undefined ? {} : { Authorization: authorization },
        });
      const azureNone = await azure(hook);
      expectStatus(azureNone, [401], "azure devops without credentials");
      expect(
        asRecord(azureNone.json).error === "Invalid credentials",
        "azure devops says the credentials are invalid",
      );
      expectStatus(await azure(hook, basic("wrong")), [401], "azure devops with a wrong password");
      expectStatus(
        await azure(hook, `Bearer ${secret("azure")}`),
        [401],
        "azure devops with a bearer instead of basic",
      );
      const azureOk = await azure(hook, basic(secret("azure")));
      expectStatus(azureOk, [200], "azure devops with the right password");
      expect(
        asRecord(azureOk.json).created === false,
        "an unsupported azure event creates no task",
      );

      const commentEvent = JSON.stringify({
        id: "comment-e2e",
        eventType: "ms.vss-code.git-pullrequest-comment-event",
        publisherId: "tfs",
        resource: {
          comment: {
            id: 291,
            parentCommentId: 0,
            author: {
              id: "azure-e2e",
              displayName: "Azure E2E",
              uniqueName: `azure-e2e-${ctx.nonce}`,
            },
            content: "Please review, @swarm.azure.bot",
            publishedDate: "2026-12-29T00:00:00Z",
            commentType: "text",
            _links: {
              threads: {
                href: "https://dev.azure.com/example/project/_apis/git/repositories/repo/pullRequests/7/threads/4",
              },
            },
          },
          pullRequest: {
            repository: {
              id: "repo",
              name: "app",
              url: "https://dev.azure.com/example/project/_apis/git/repositories/repo",
              remoteUrl: "https://dev.azure.com/example/project/_git/app",
              project: { id: "project", name: "project" },
            },
            pullRequestId: 7,
            status: "active",
            createdBy: { id: "author", displayName: "Author", uniqueName: "author@example.test" },
            title: "E2E Azure DevOps mention",
            sourceRefName: "refs/heads/feature",
            targetRefName: "refs/heads/main",
            url: "https://dev.azure.com/example/project/_apis/git/repositories/repo/pullRequests/7",
            _links: {
              web: { href: "https://dev.azure.com/example/project/_git/app/pullrequest/7" },
            },
          },
        },
        resourceContainers: {
          account: { id: "account", baseUrl: "https://dev.azure.com/example" },
        },
      });
      const mentionComment = await azure(commentEvent, basic(secret("azure")));
      expectStatus(mentionComment, [200], "Azure DevOps bot-name mention comment");
      const azureTaskId = asRecord(mentionComment.json).taskId;
      expect(
        asRecord(mentionComment.json).created === true && typeof azureTaskId === "string",
        `saved Azure DevOps bot name creates a task: ${mentionComment.text}`,
      );
      const azureTask = ctx.db.get<{ task: string }>(
        sql`SELECT task FROM agent_tasks WHERE id = ${String(azureTaskId)}`,
      );
      expect(
        azureTask?.task.includes("Please review") === true,
        "Azure DevOps mention creates task with comment context",
      );
      expectStatus(
        await azure("not json", basic(secret("azure"))),
        [400],
        "azure devops with a non-json body",
      );

      // ── Bitbucket ──────────────────────────────────────────────────────────
      const bitbucketBody = JSON.stringify({ repository: { full_name: "acme/app" } });
      const bitbucket = (body: string | Uint8Array, signature?: string) =>
        ctx.api("POST", "/api/bitbucket/webhook", {
          apiKey: null,
          rawBody: body,
          headers: {
            "X-Event-Key": "repo:push",
            ...(signature === undefined ? {} : { "X-Hub-Signature": signature }),
          },
        });
      const bitbucketNone = await bitbucket(bitbucketBody);
      expectStatus(bitbucketNone, [401], "bitbucket without a signature");
      expect(
        asRecord(bitbucketNone.json).error === "Invalid signature",
        "bitbucket says the signature is invalid",
      );
      expectStatus(
        await bitbucket(bitbucketBody, "sha256=deadbeef"),
        [401],
        "bitbucket with a wrong signature",
      );
      expectStatus(
        await bitbucket(
          bitbucketBody,
          createHmac("sha1", secret("bitbucket")).update(bitbucketBody).digest("hex"),
        ),
        [401],
        "bitbucket with an unprefixed signature",
      );
      const bitbucketOk = await bitbucket(
        bitbucketBody,
        hmacSignature(secret("bitbucket"), bitbucketBody),
      );
      expectStatus(bitbucketOk, [200], "bitbucket with the right signature");
      expect(
        asRecord(bitbucketOk.json).created === false,
        "an unhandled bitbucket event creates no task",
      );
      expectStatus(
        await bitbucket("not json", hmacSignature(secret("bitbucket"), "not json")),
        [400],
        "bitbucket with a signed non-json body",
      );
      const oversized = new Uint8Array(1024 * 1024 + 4096).fill(97);
      expectStatus(
        await bitbucket(oversized, "sha256=00"),
        [413],
        "bitbucket with a body over 1 MiB",
      );

      await checkMentionFollowUps(ctx, secret, guest, commentEvent);

      // ── AgentMail (Svix) ───────────────────────────────────────────────────
      const mail = JSON.stringify({
        event_type: "message.received",
        event_id: `evt_${ctx.nonce}`,
        message: {
          inbox_id: `inb_${ctx.nonce}`,
          message_id: `msg_${ctx.nonce}`,
          from_: ["sender@example.com"],
          to: [`inb_${ctx.nonce}@agentmail.to`],
          subject: "e2e",
          text: "hello",
        },
      });
      const agentmail = (body: string, headers: Record<string, string>) =>
        ctx.api("POST", "/api/agentmail/webhook", { apiKey: null, rawBody: body, headers });
      expectStatus(await agentmail(mail, {}), [401], "agentmail without svix headers");
      const wrong = svixHeaders(agentmailSecret, mail);
      expectStatus(
        await agentmail(mail, { ...wrong, "svix-signature": "v1,AAAA" }),
        [401],
        "agentmail with a wrong signature",
      );
      expectStatus(
        await agentmail(
          mail,
          svixHeaders(`whsec_${Buffer.from("another-secret").toString("base64")}`, mail),
        ),
        [401],
        "agentmail signed with another secret",
      );
      // A verified delivery must be archived before it is acknowledged. This one has no
      // thread ID, so it cannot be archived and the sender is told to retry.
      const archived = await agentmail(mail, svixHeaders(agentmailSecret, mail));
      expectStatus(archived, [503], "agentmail with a verified signature");
      expect(
        asRecord(archived.json).error === "Inbound archive unavailable",
        "a verified delivery that cannot be archived asks for a retry",
      );

      await checkAgentMailSenders(ctx, agentmailSecret, mailDomain, async () => {
        await putConfig(ctx, { key: "AGENTMAIL_SENDER_DOMAIN_FILTER", value: "" });
        await reloadConfig(ctx);
      });

      // ── Kapso (HMAC secret read straight from config) ──────────────────────
      const kapso = (body: string, signature?: string) =>
        ctx.api("POST", "/api/integrations/kapso/webhook", {
          apiKey: null,
          rawBody: body,
          headers: signature === undefined ? {} : { "X-Webhook-Signature": signature },
        });
      const inbound = (id: string, direction: string, phoneNumberId = `pn-${ctx.nonce}`) =>
        JSON.stringify({
          phone_number_id: phoneNumberId,
          conversation: { id: `conv-${ctx.nonce}` },
          message: {
            id,
            from: "34600000000",
            type: "text",
            text: { body: "hi" },
            kapso: { direction },
          },
        });
      const kapsoNone = await kapso(inbound(`wamid-a-${ctx.nonce}`, "inbound"));
      expectStatus(kapsoNone, [401], "kapso without a signature");
      expect(
        asRecord(kapsoNone.json).error === "Invalid signature",
        "kapso says the signature is invalid",
      );
      expectStatus(
        await kapso(inbound(`wamid-a-${ctx.nonce}`, "inbound"), "sha256=deadbeef"),
        [401],
        "kapso with a wrong signature",
      );
      expectStatus(
        await kapso("not json", hmacSignature(secret("kapso"), "not json")),
        [400],
        "kapso with a signed non-json body",
      );
      const outbound = inbound(`wamid-out-${ctx.nonce}`, "outbound");
      const skipped = await kapso(outbound, hmacSignature(secret("kapso"), outbound));
      expectStatus(skipped, [200], "kapso outbound event");
      expect(asRecord(skipped.json).routing === "skip", "an outbound event is skipped");
      const unmapped = inbound(`wamid-b-${ctx.nonce}`, "inbound");
      const first = await kapso(unmapped, hmacSignature(secret("kapso"), unmapped));
      expectStatus(first, [200], "kapso inbound for an unregistered number");
      expect(
        asRecord(first.json).routing === "no_mapping",
        "an unregistered number has no routing",
      );
      const replay = await kapso(unmapped, hmacSignature(secret("kapso"), unmapped));
      expect(
        asRecord(replay.json).routing === "duplicate",
        "a redelivered message is deduplicated",
      );
      expect(
        ctx.db.get(
          sql`SELECT 1 AS one FROM agent_tasks WHERE "taskType" = 'kapso-inbound' AND task LIKE ${`%${ctx.nonce}%`}`,
        ) === null,
        "an unrouted message creates no task",
      );

      // ── body limit: the body is read before the signature check ────────────
      await expectWebhookBodyTooLarge(ctx, "/api/github/webhook", {
        "X-GitHub-Event": "pull_request",
      });
      await expectWebhookBodyTooLarge(ctx, "/api/agentmail/webhook");
      await expectWebhookBodyTooLarge(ctx, "/api/integrations/kapso/webhook");

      // ── back to the disabled contract ──────────────────────────────────────
      for (const id of rows.splice(0)) await deleteConfig(ctx, id);
      await reloadConfig(ctx);
      let restored = false;
      await pollUntil(
        async () => {
          const probe = await ctx.api("POST", "/api/gitlab/webhook", {
            apiKey: null,
            rawBody: push,
          });
          restored = probe.status === 503;
          return restored;
        },
        5_000,
        100,
      );
      expect(restored, "removing the secrets disables the gitlab webhook again");
      await expectDisabled(ctx, "after removing the config");
    } finally {
      await cleanup.run();
      try {
        await reloadConfig(ctx);
      } catch {
        // The run already failed; the reload is best effort.
      }
    }
  },
};
