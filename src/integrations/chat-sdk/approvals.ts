import {
  type ActionEvent,
  Actions,
  Button,
  type ButtonElement,
  Card,
  type CardElement,
  CardText,
  type Chat,
  LinkButton,
} from "chat";
import { getApprovalRequestById, getTaskById, updateApprovalRequestNotifications } from "@/be/db";
import { answerApprovalFromChat } from "@/http/approval-chat-answer";
import { chatThreadOfContextKey } from "@/tasks/context-key";
import { scrubSecrets } from "@/utils/secret-scrubber";
import {
  type ApprovalQuestionLike,
  inlineApprovalChoices,
  inlineApprovalQuestion,
  isChatApprovalChannel,
} from "@/workflows/approval-inline";
import {
  type ApprovalNotificationChannel,
  dispatchApprovalNotifications,
} from "@/workflows/approval-notifications";
import { workflowEventBus } from "@/workflows/event-bus";
import { trackBackground } from "./background";
import { errorMessage } from "./logger";
import { getChatInstance } from "./runtime";

/**
 * Button id prefix; the rest is the `InlineChoice.choice`, the value the
 * request id. Telegram callback data is 64 bytes: `ha:<choice>` plus a UUID fits.
 */
export const CHAT_APPROVAL_ACTION_PREFIX = "ha:";

/**
 * Discord refuses a whole card over its embed title, embed description or
 * button label limit. A cut text is complete on the dashboard page. Scrubbed
 * first, so the cut cannot leave half a secret.
 */
function clip(text: string, max: 80 | 256 | 4096): string {
  const clean = scrubSecrets(text);
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

/**
 * The pending approval card. A simple request gets answer buttons; choices
 * that need typed text (a text answer) stay on the dashboard, since these
 * cards open no form. Deny rejects without a reason.
 */
export function buildChatApprovalCard(input: {
  requestId: string;
  title: string;
  questions: ReadonlyArray<ApprovalQuestionLike>;
  approvalUrl: string;
  timeoutText?: string;
}): CardElement {
  const question = inlineApprovalQuestion(input.questions);
  const buttons: ButtonElement[] = question
    ? inlineApprovalChoices(question)
        .filter((choice) => choice.needsText !== "required")
        .map((choice) =>
          Button({
            id: `${CHAT_APPROVAL_ACTION_PREFIX}${choice.choice}`,
            label: clip(choice.label, 80),
            value: input.requestId,
            ...(choice.style ? { style: choice.style } : {}),
          }),
        )
    : [];
  const lines = input.questions.map((q) => `• ${(q.label ?? "").replace(/\s+/g, " ").trim()}`);
  return Card({
    title: clip(`Approval required: ${input.title}`, 256),
    children: [
      CardText(
        clip([...lines, ...(input.timeoutText ? [input.timeoutText] : [])].join("\n"), 4096),
      ),
      Actions([...buttons, LinkButton({ url: input.approvalUrl, label: "Open in UI" })]),
    ],
  });
}

/** The resolved card: the outcome line and a dashboard link, no answer buttons. */
export function buildResolvedChatApprovalCard(outcome: string, approvalUrl: string): CardElement {
  return Card({
    title: clip(outcome, 256),
    children: [Actions([LinkButton({ url: approvalUrl, label: "View" })])],
  });
}

async function handleApprovalAction(event: ActionEvent): Promise<void> {
  const outcome = await answerApprovalFromChat({
    requestId: event.value ?? "",
    choice: event.actionId.slice(CHAT_APPROVAL_ACTION_PREFIX.length),
    identity: { kind: event.adapter.name, externalId: event.user.userId },
  });
  // A resolve edits the card through the resolve hook; nothing else to say.
  if (outcome.kind === "resolved" || !event.thread) return;
  try {
    // Telegram and Discord have no ephemeral messages here: the refusal goes to the clicker's DM.
    // Teams shows it to the clicker only. The group never sees it.
    await event.thread.postEphemeral(event.user, outcome.message, { fallbackToDM: true });
  } catch (error) {
    console.warn(`[chat-sdk] Approval button reply not sent: ${errorMessage(error)}`);
  }
}

export function registerChatApprovalActions(chat: Chat): void {
  chat.onAction(async (event) => {
    if (!event.actionId.startsWith(CHAT_APPROVAL_ACTION_PREFIX) || !event.value) return;
    const work = handleApprovalAction(event);
    trackBackground(work);
    await work.catch(() => undefined);
  });
}

/**
 * Post the approval card of an agent's `request-human-input` into the chat
 * thread its task came from. Only that tool emits `approval.created`; a request
 * that already has notification channels (workflow HITL, `POST
 * /api/approval-requests`) posted its own cards and is left alone.
 */
export async function postApprovalToOriginThread(data: unknown): Promise<void> {
  const { requestId, sourceTaskId } = data as { requestId?: string; sourceTaskId?: string };
  if (!requestId || !sourceTaskId) return;
  const target = chatThreadOfContextKey((await getTaskById(sourceTaskId))?.contextKey);
  if (!target || !isChatApprovalChannel(target.adapter) || !getChatInstance(target.adapter)) return;
  const request = await getApprovalRequestById(requestId);
  if (request?.status !== "pending" || request.notificationChannels?.length) return;
  // Anyone in the group can click, so only the task's requester may answer here.
  // The marker is stored before the card exists, so no click can beat it.
  const card: ApprovalNotificationChannel = {
    channel: target.adapter,
    target: target.threadId,
    answerer: "requester",
  };
  await updateApprovalRequestNotifications(requestId, [card]);
  await dispatchApprovalNotifications({
    requestId,
    title: request.title,
    questions: request.questions as ApprovalQuestionLike[],
    timeoutSeconds: request.timeoutSeconds ?? undefined,
    notifications: [card],
  });
}

function onApprovalCreated(data: unknown): void {
  // A failed post is logged; the request stays answerable on the dashboard.
  trackBackground(postApprovalToOriginThread(data), { optional: true });
}

/** Subscribe to `approval.created`. Idempotent: `on` with the same listener twice would post twice. */
export function startChatApprovalListener(): void {
  workflowEventBus.off("approval.created", onApprovalCreated);
  workflowEventBus.on("approval.created", onApprovalCreated);
}

export function stopChatApprovalListener(): void {
  workflowEventBus.off("approval.created", onApprovalCreated);
}
