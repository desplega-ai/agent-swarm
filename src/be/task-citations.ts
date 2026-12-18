import type { TaskCitationTargetKind } from "@desplega/storage";
import * as z from "zod";
import type { TaskAttachment } from "../types";
import { getAppUrl } from "../utils/constants";
import { isEnvFlagEnabled } from "../utils/env-flag";
import { getGitHubLinkConfig } from "../utils/github-host";
import { taskAttachmentDisplayUrl } from "../utils/task-attachment-links";
import { citationHttpUrl, citationVerifies, type TaskCitation } from "../utils/task-citations";
import { getStorage } from "./storage";

export const MAX_TASK_CITATIONS = 50;

export const CitationInputSchema = z.object({
  index: z.number().int().min(1),
  kind: z.enum(["task", "memory", "github", "slack", "agent-fs", "page", "script-run", "url"]),
  ref: z.string().max(2048),
  label: z.string().max(200).optional(),
  quote: z.string().max(300).optional(),
  general: z.boolean().optional(),
  verifies: z.string().max(200).optional(),
});
export const TaskCitationSchema = CitationInputSchema.extend({
  label: z.string().nullable().optional(),
  verifies: z.string().nullable().optional(),
  quote: z.string().nullable().optional(),
  resolvedUrl: z.string().nullable(),
  verified: z.enum(["true", "false", "unchecked"]),
});
type CitationInput = z.infer<typeof CitationInputSchema>;

/** Canonical github.com URL for `owner/repo#N`, `owner/repo@sha`, or a pull/issues/commit URL. */
export function githubCitationUrl(ref: string): string | null {
  const { host, webUrl } = getGitHubLinkConfig();
  const hostRe = host.replace(/[.]/g, "\\.");
  const repo = "([\\w.-]+)\\/([\\w.-]+)";
  const short = ref.trim().match(new RegExp(`^${repo}(?:#(\\d+)|@([0-9a-f]{7,40}))$`, "i"));
  if (short) {
    return short[3]
      ? `${webUrl}/${short[1]}/${short[2]}/issues/${short[3]}`
      : `${webUrl}/${short[1]}/${short[2]}/commit/${short[4]!.toLowerCase()}`;
  }
  const full = ref
    .trim()
    .match(
      new RegExp(
        `^https?:\\/\\/(?:www\\.)?${hostRe}\\/${repo}\\/(?:(pull|issues)\\/(\\d+)|commit\\/([0-9a-f]{7,40}))(?:[/?#].*)?$`,
        "i",
      ),
    );
  if (!full) return null;
  return full[3]
    ? `${webUrl}/${full[1]}/${full[2]}/${full[3].toLowerCase()}/${full[4]}`
    : `${webUrl}/${full[1]}/${full[2]}/commit/${full[5]!.toLowerCase()}`;
}

export function buildCitationUrl(citation: CitationInput): string | null {
  try {
    const { kind, ref } = citation;
    if (kind === "url") return citationHttpUrl(ref);
    if (kind === "github") return githubCitationUrl(ref);
    // Typed refs are identifiers, never arbitrary URLs.
    if (!ref.trim() || /:\/\//.test(ref)) return null;
    if (kind === "task") return citationHttpUrl(`${getAppUrl()}/tasks/${encodeURIComponent(ref)}`);
    if (kind === "page" || kind === "agent-fs") {
      // Stored, so an agent-fs file keeps its live URL (`comb: false`). The
      // dashboard maps it to Comb when it renders, so turning COMB_ENABLED off
      // later leaves no dead dashboard links behind.
      return citationHttpUrl(
        taskAttachmentDisplayUrl(
          {
            kind,
            pageId: kind === "page" ? encodeURIComponent(ref) : undefined,
            path: kind === "agent-fs" ? ref : undefined,
          } as TaskAttachment,
          { comb: false },
        ),
      );
    }
    // Memory/run routes and Slack workspace permalinks have no canonical builder here.
    return null;
  } catch {
    // Malformed refs (including invalid Unicode) must never block task completion.
    return null;
  }
}

const CITATION_TARGET_KINDS: readonly string[] = ["task", "memory", "page", "script-run"];

function isCitationTargetKind(kind: string): kind is TaskCitationTargetKind {
  return CITATION_TARGET_KINDS.includes(kind);
}

function memoryQuoteMatches(body: string, quote: string): boolean {
  const normalize = (value: string) => value.replace(/\s+/g, " ").trim();
  return normalize(body).includes(normalize(quote));
}

export async function upsertTaskCitations(
  taskId: string,
  citations: CitationInput[],
): Promise<void> {
  const tasks = getStorage().repos.tasks;
  const indices = new Set((await getTaskCitations(taskId)).map((entry) => entry.index));
  for (const citation of citations.slice(0, MAX_TASK_CITATIONS)) {
    if (!CitationInputSchema.safeParse(citation).success) continue;
    if (!indices.has(citation.index) && indices.size >= MAX_TASK_CITATIONS) continue;
    indices.add(citation.index);
    let verified: TaskCitation["verified"] = "unchecked";
    if (isCitationTargetKind(citation.kind)) {
      try {
        const row = await tasks.findCitationTarget(citation.kind, citation.ref);
        verified =
          row &&
          (citation.kind !== "memory" ||
            citation.quote === undefined ||
            memoryQuoteMatches(row.content ?? "", citation.quote))
            ? "true"
            : "false";
      } catch {
        // Verification is advisory; transient lookup errors must not block completion.
        verified = "unchecked";
      }
    }
    await tasks.upsertTaskCitation(taskId, {
      index: citation.index,
      kind: citation.kind,
      ref: citation.ref,
      label: citation.label ?? null,
      quote: citation.quote ?? null,
      resolvedUrl: buildCitationUrl(citation),
      verified,
      general: !!citation.general,
      // A blank claim proves nothing: store it as absent.
      verifies: citationVerifies(citation),
    });
  }
}

/**
 * A task's citations. `verifies` is dropped while verifications are off;
 * `withVerifies` keeps it for the completion check, so a markerless
 * verification is never refused as unreferenced.
 */
export async function getTaskCitations(
  taskId: string,
  { withVerifies = isCitationVerifiesEnabled() } = {},
): Promise<TaskCitation[]> {
  const rows = (await getStorage().repos.tasks.listTaskCitations(taskId)) as (Omit<
    TaskCitation,
    "general"
  > & { general: number })[];
  return rows.map((row) => fromRow(row, withVerifies));
}

/**
 * Verifications switch (`CITATION_VERIFIES_ENABLED`, on by default; set it to
 * `false` to turn it off). Off: store-progress skips the done-claim refusal and reads for
 * display drop `verifies`, so no surface shows a check. Stored claims return when on.
 */
export function isCitationVerifiesEnabled(): boolean {
  return isEnvFlagEnabled("CITATION_VERIFIES_ENABLED", true);
}

function fromRow(
  row: Omit<TaskCitation, "general"> & { general: number },
  withVerifies = isCitationVerifiesEnabled(),
): TaskCitation {
  return { ...row, general: row.general === 1, verifies: withVerifies ? row.verifies : null };
}

/** Bound-parameter chunk for `IN (...)`, well under SQLite's variable limit. */
const TASK_ID_CHUNK = 500;

/**
 * Batched {@link getTaskCitations}: one query per 500 task ids. Every
 * requested id is a key; each list keeps `citation_index` order.
 */
export async function getTaskCitationsForTasks(
  taskIds: string[],
): Promise<Map<string, TaskCitation[]>> {
  const ids = [...new Set(taskIds)];
  const byTask = new Map<string, TaskCitation[]>(ids.map((id) => [id, []]));
  for (let i = 0; i < ids.length; i += TASK_ID_CHUNK) {
    const chunk = ids.slice(i, i + TASK_ID_CHUNK);
    const rows = (await getStorage().repos.tasks.listTaskCitationsForTasks(chunk)) as (Omit<
      TaskCitation,
      "general"
    > & { general: number; taskId: string })[];
    for (const { taskId, ...row } of rows) {
      byTask.get(taskId)?.push(fromRow(row));
    }
  }
  return byTask;
}

/**
 * The completion citation check refuses at most once per task. The refusal
 * is an `agent_log` row, so it also shows in the task's activity timeline.
 */
export async function hasTaskCitationCheckRefusal(taskId: string): Promise<boolean> {
  return getStorage().repos.agents.hasTaskLogEvent(taskId, "task_citation_check_refused");
}

/** The completion verification check also refuses at most once per task. */
export async function hasTaskVerificationCheckRefusal(taskId: string): Promise<boolean> {
  return getStorage().repos.agents.hasTaskLogEvent(taskId, "task_verification_check_refused");
}
