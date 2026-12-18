import { createHash } from "node:crypto";
import { toCard } from "@json-render/chat";
import type { ActionEvent, CardChild, Chat } from "chat";
import { runTaskUiAction, type TaskUiActionResult, taskUiActionReply } from "@/ui-spec/actions";
import { UI_SPEC_CARD_LIMITS } from "@/utils/task-ui-spec";
import { trackBackground } from "./background";
import { resolveChatSender } from "./inbound";
import { errorMessage } from "./logger";
import { editChatMessage } from "./outbound";
import { SqliteChatState } from "./state";

/**
 * Button id prefix of a card `Button`; the rest is a lookup token. Telegram
 * callback data is 64 bytes, so the task and action ids stay server-side.
 */
export const CHAT_UI_ACTION_PREFIX = "ua:";
const KEY_PREFIX = "ui-action:";
/** A card button older than this answers like a button with no action. */
const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

type ChatUiActionTarget = { taskId: string; actionId: string };

/** Same task and action, same token: a relay retry or a refresh rewrites one row. */
function tokenOf(taskId: string, actionId: string): string {
  return createHash("sha256").update(`${taskId}:${actionId}`).digest("base64url").slice(0, 16);
}

/**
 * The card's children with every callback Button pointed at a stored lookup
 * token instead of the spec's action id. LinkButtons stay as they are.
 */
export async function withChatUiActionButtons(
  taskId: string,
  children: CardChild[],
): Promise<CardChild[]> {
  const out: CardChild[] = [];
  for (const child of children) {
    if (child.type === "section") {
      out.push({ ...child, children: await withChatUiActionButtons(taskId, child.children) });
      continue;
    }
    if (child.type !== "actions") {
      out.push(child);
      continue;
    }
    const buttons: typeof child.children = [];
    for (const element of child.children) {
      if (element.type !== "button") {
        buttons.push(element);
        continue;
      }
      const token = tokenOf(taskId, element.id);
      const target: ChatUiActionTarget = { taskId, actionId: element.id };
      await new SqliteChatState().set(`${KEY_PREFIX}${token}`, target, TOKEN_TTL_MS);
      buttons.push({ ...element, id: `${CHAT_UI_ACTION_PREFIX}${token}`, value: undefined });
    }
    out.push({ ...child, children: buttons });
  }
  return out;
}

/** Replace the clicked card with the refreshed one. False when it could not be edited. */
async function editRefreshedCard(
  event: ActionEvent,
  taskId: string,
  result: Extract<TaskUiActionResult, { status: "refreshed" }>,
): Promise<boolean> {
  try {
    const card = toCard(result.uiSpec.spec as Parameters<typeof toCard>[0], {
      limits: UI_SPEC_CARD_LIMITS,
    });
    await editChatMessage({
      adapter: event.adapter.name,
      threadId: event.threadId,
      messageId: event.messageId,
      card: { ...card, children: await withChatUiActionButtons(taskId, card.children) },
    });
    return true;
  } catch (error) {
    console.warn(`[chat-sdk] Refreshed card of task ${taskId} not edited: ${errorMessage(error)}`);
    return false;
  }
}

async function handleUiAction(event: ActionEvent): Promise<void> {
  const token = event.actionId.slice(CHAT_UI_ACTION_PREFIX.length);
  const target = await new SqliteChatState().get<ChatUiActionTarget>(`${KEY_PREFIX}${token}`);
  const actorUserId = await resolveChatSender(event.adapter.name, event.user.userId, {
    sampleEventType: "ui_action",
    sampleContext: target?.actionId ?? event.actionId,
  });
  const result: TaskUiActionResult = target
    ? await runTaskUiAction({
        taskId: target.taskId,
        actionId: target.actionId,
        surface: "chat",
        actorUserId,
      })
    : { status: "unknown_action" };

  const edited =
    target && result.status === "refreshed"
      ? await editRefreshedCard(event, target.taskId, result)
      : false;
  const reply = taskUiActionReply(result, edited);
  if (!reply || !event.thread) return;
  try {
    // Telegram has no ephemeral messages: the reply goes to the clicker's DM, never the group.
    await event.thread.postEphemeral(event.user, reply, { fallbackToDM: true });
  } catch (error) {
    console.warn(`[chat-sdk] Card button reply not sent: ${errorMessage(error)}`);
  }
}

/** Run a task card's Button actions on Chat SDK clicks, with the Slack click's gates. */
export function registerChatUiActions(chat: Chat): void {
  chat.onAction(async (event) => {
    if (!event.actionId.startsWith(CHAT_UI_ACTION_PREFIX)) return;
    const work = handleUiAction(event);
    trackBackground(work);
    await work.catch(() => undefined);
  });
}
