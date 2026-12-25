/**
 * Server pause for `request-human-input` (issue 4552, step 1). Asking ends the task as
 * `superseded` + `awaiting_human`; how the question ends creates its one resume task
 * (`createApprovalFollowUpTask`), so dependents stay blocked and waits follow the resume.
 */
import {
  getAgentById,
  getChildTasks,
  getResolvedConfig,
  supersedeTask,
  updateAgentStatusFromCapacity,
} from "@/be/db";
import { getStorage } from "@/be/storage";
import { EXTENSION_SETUP_TAG } from "@/extensions/setup-task";
import { getChatInstance } from "@/integrations/chat-sdk/runtime";
import { getSlackApp } from "@/slack/app";
import { getAgentDisplayName, getAgentSlackIcon, sendWithPersona } from "@/slack/responses";
import { chatThreadOfContextKey } from "@/tasks/context-key";
import { type AgentTask, askPauseTag } from "@/types";
import { isEnvFlagEnabled } from "@/utils/env-flag";
import { isEffectiveOutputSchema } from "@/utils/output-schema";
import { scrubSecrets } from "@/utils/secret-scrubber";

/** `ASK_STOP_RESUME` (swarm_config, global or per agent). Unset = on. */
export async function isAskStopResumeOn(agentId: string): Promise<boolean> {
  const rows = await getResolvedConfig(agentId);
  return isEnvFlagEnabled("ASK_STOP_RESUME", true, {
    ...process.env,
    ...Object.fromEntries(rows.map((row) => [row.key, row.value])),
  });
}

/** Why `task` keeps running after it asks, or null when it can pause. */
export function askPauseBlocker(task: AgentTask): string | null {
  if (task.workflowRunId || task.workflowRunStepId) return "it is a workflow step";
  // The script run waits on this exact task and fails on `superseded`.
  if (task.taskType === "script-run-step") return "it is a script-run step";
  if (task.tags.includes(EXTENSION_SETUP_TAG)) return "it is an extension setup task";
  if (isEffectiveOutputSchema(task.outputSchema)) return "it has an outputSchema";
  if (task.status !== "in_progress") return `it is ${task.status}, not in progress`;
  // A pause needs the question to reach the person where they asked.
  if (task.slackChannelId && task.slackThreadTs) {
    return getSlackApp() ? null : "Slack is not connected, so its thread cannot get the question";
  }
  const chat = chatThreadOfContextKey(task.contextKey);
  if (!chat || (chat.adapter === "telegram" && getChatInstance("telegram"))) return null;
  return `the server cannot post the question to its ${chat.adapter} chat, so share the link there yourself`;
}

/** End `task` as waiting on a person. False when another writer ended it first. */
export async function pauseTaskForQuestion(
  task: AgentTask,
  requestId: string,
  url: string,
): Promise<boolean> {
  return await getStorage().transaction(async () => {
    const paused = await supersedeTask(task.id, {
      reason: "asked a person",
      statusKind: "awaiting_human",
      resumeTaskId: null,
    });
    if (!paused) return false;
    const tasks = getStorage().repos.tasks;
    await tasks.setTaskOutput(task.id, `Waiting on a person: ${url}`);
    await tasks.setTaskTags(
      task.id,
      JSON.stringify([...paused.tags, askPauseTag(requestId)]),
      true,
    );
    if (task.agentId) await updateAgentStatusFromCapacity(task.agentId);
    return true;
  });
}

/** The resume task of a task, if one was already created. */
export async function findContinuationTask(taskId: string): Promise<AgentTask | undefined> {
  return (await getChildTasks(taskId)).find(
    (child) => child.source === "system" && child.taskType === "resume",
  );
}

/** Post the question into the task's Slack thread. Returns why it could not. */
export async function postAskNotice(
  task: AgentTask,
  title: string,
  url: string,
): Promise<string | null> {
  const safe = title.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  try {
    const agent = await getAgentById(task.agentId!);
    await sendWithPersona(getSlackApp()!.client, {
      channel: task.slackChannelId!,
      thread_ts: task.slackThreadTs!,
      text: scrubSecrets(`⏸️ *Waiting on a person:* ${safe}\n<${url}|Answer the question>`),
      username: getAgentDisplayName(agent!),
      icon: getAgentSlackIcon(agent!),
    });
    return null;
  } catch (error) {
    console.warn("[Slack] Question not posted:", scrubSecrets(String(error)));
    return "the question could not be posted to its Slack thread";
  }
}
