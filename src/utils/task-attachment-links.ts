import type { SteeringAttachment, TaskAttachment } from "../types";
import {
  agentFsFileLinkQuery,
  agentFsFileRoute,
  buildAgentFsLiveUrl,
  getAppUrl,
  resolveAgentFsLinkBase,
} from "./constants";

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * A ready-to-run command that downloads a task attachment's bytes from inside a
 * worker container through the provider-agnostic raw route — MCP_BASE_URL, the
 * API key and AGENT_ID are already in every worker's env. Each attachment gets
 * its own directory, so two attachments with the same name (every pasted
 * screenshot is "image.png") never overwrite each other; the path is quoted
 * because attachment names come from users.
 */
export function taskAttachmentFetchCommand(
  taskId: string,
  attachmentId: string,
  name: string,
): string {
  const url = `$MCP_BASE_URL/api/fs/tasks/${taskId}/files/${attachmentId}/raw`;
  const outPath = shellQuote(`/tmp/attachments/${attachmentId}/${name.replace(/\//g, "_")}`);
  return `curl -s -H "Authorization: Bearer \${AGENT_SWARM_API_KEY:-$API_KEY}" -H "X-Agent-ID: $AGENT_ID" "${url}" --create-dirs -o ${outPath}`;
}

/**
 * The file list appended to a steering message's text, one fetch command per
 * file (the same recipe as a task's attachments section). Empty for a
 * text-only message. Each file names its own task: a message carried to a
 * successor task still points at the task it was uploaded to.
 */
export function steeringAttachmentsSection(
  attachments: readonly SteeringAttachment[] | undefined,
): string {
  if (!attachments?.length) return "";
  const lines = attachments.map((a) => {
    const details = [a.mimeType, a.sizeBytes !== undefined ? `${a.sizeBytes} bytes` : undefined]
      .filter(Boolean)
      .join(", ");
    const cmd = taskAttachmentFetchCommand(a.taskId, a.id, a.name);
    return `- ${a.name}${details ? ` (${details})` : ""}: \`${cmd}\``;
  });
  return `\n\n📎 Attached file(s), fetch directly:\n${lines.join("\n")}`;
}

/**
 * The link a human (Slack, prompts, citations) sees for an attachment. An
 * agent-fs file links to the base from `resolveAgentFsLinkBase` (the dashboard
 * when Comb is on and `APP_URL` is set, else the agent-fs live UI), else to
 * the raw `agent-fs:<path>`. `comb: false` always links to the live UI. A
 * worker-volume `shared-fs` path is a plain `shared-fs:<path>` label.
 */
export function taskAttachmentDisplayUrl(
  attachment: TaskAttachment,
  opts: { comb?: boolean } = {},
): string {
  if (attachment.kind === "url") return attachment.url ?? "";
  if (attachment.kind === "page") {
    return attachment.pageId ? `${getAppUrl()}/pages/${attachment.pageId}` : "page:";
  }

  // A worker-volume path (legacy rows carry providerId "agent-fs") has no
  // provider object behind it: show the path, never a link that cannot open.
  if (attachment.kind === "shared-fs" && attachment.providerId !== "local-fs") {
    return `shared-fs:${attachment.path ?? ""}`;
  }

  if (attachment.providerId === "agent-fs" || attachment.kind === "agent-fs") {
    const file = { path: attachment.path, orgId: attachment.orgId, driveId: attachment.driveId };
    const fallback = `agent-fs:${attachment.path ?? ""}`;
    if (opts.comb === false) return buildAgentFsLiveUrl(file) ?? fallback;
    const linkBase = resolveAgentFsLinkBase("attachment");
    const route = agentFsFileRoute(file);
    return route ? `${linkBase}/file/~/${route}${agentFsFileLinkQuery(linkBase)}` : fallback;
  }

  if (attachment.providerId === "local-fs") {
    return `${getAppUrl()}/api/fs/tasks/${attachment.taskId}/files/${attachment.id}/raw`;
  }

  return attachment.path ?? attachment.providerKey ?? "";
}
