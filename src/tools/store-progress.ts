import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import {
  completeTask,
  createApprovalRequest,
  createLogEntry,
  failTask,
  getAgentById,
  getAgentCurrentTask,
  getResolvedConfig,
  getSwarmConfigs,
  getTaskById,
  insertTaskAttachment,
  skipTask,
  updateAgentStatusFromCapacity,
  updateTaskProgress,
} from "@/be/db";
import { LEARNING_TTL_DAYS } from "@/be/memory/constants";
import {
  LEARNING_MAX_TAGS,
  LEARNING_MIN_CHARS,
  storeTaskLearning,
  type TaskLearningResult,
} from "@/be/memory/task-learning";
import { getStorage } from "@/be/storage";
import {
  buildCitationUrl,
  CitationInputSchema,
  getTaskCitations,
  hasTaskCitationCheckRefusal,
  hasTaskVerificationCheckRefusal,
  isCitationVerifiesEnabled,
  MAX_TASK_CITATIONS,
  upsertTaskCitations,
} from "@/be/task-citations";
import { hasTaskUiSpecCheckRefusal, upsertTaskUiSpec } from "@/be/task-ui-spec";
import { AgentFsProvider } from "@/fs/agent-fs-provider";
import { linkProgress } from "@/links/progress";
import { can } from "@/rbac";
import { finalizeSkippedTaskReaction, skipReasonFrom } from "@/tasks/task-skip";
import { runTaskTerminalEffects } from "@/tasks/task-terminal-effects";
import {
  getTaskOutputValidationError,
  guardTerminalTaskResultWrite,
} from "@/tasks/terminal-result-guard";
import {
  createToolRegistrar,
  detailsWithData,
  swarmToolOutputSchema,
  toolErr,
  toolOk,
} from "@/tools/utils";
import {
  AgentTaskStatusSchema,
  type AttachmentInput,
  AttachmentInputSchema,
  isTerminalTaskStatus,
} from "@/types";
import { TaskUiSpecInputSchema } from "@/ui-spec/schema";
import { scriptActionIssues, scriptActionPinIssues } from "@/ui-spec/script-actions";
import { validateTaskUiSpec } from "@/ui-spec/validate";
import { getAppUrl } from "@/utils/constants";
import { isEnvFlagEnabled } from "@/utils/env-flag";
import { scrubSecrets } from "@/utils/secret-scrubber";
import {
  citationDropReason,
  citationVerifies,
  doneClaim,
  taskCitationIssues,
  taskCitationWarnings,
} from "@/utils/task-citations";
import { LINK_WRITING_RULE, vcsLinkMismatchWarnings } from "@/vcs/link-mismatch";
import { ensure } from "../utils/business-use";

// Phase 11: the `cost` / `costData` field was removed from this tool's input
// schema. Adapters (claude/codex/pi/opencode/devin/claude-managed) are the
// sole writers of `session_costs` rows via `POST /api/session-costs`. Agents
// calling `store-progress` rarely knew the real numbers and historically
// echoed the schema example, producing noise rows keyed `mcp-<taskId>-<ts>`
// that double-counted alongside the harness's authoritative entry.

// Deliberately narrow and phrase-based (not a bare "wait"/"block" substring
// match) to under-fire rather than over-fire: measured against 196 real
// progress rows across all statuses, this matched 0 — see PR body for the
// full false-positive measurement methodology.
const BLOCKED_WAITING_PATTERN =
  /\b(waiting (for|on)|blocked (on|until|by)|still waiting|awaiting)\b/i;

// Below this, two check-ins are close enough together that "blocked" reads as
// noise and calling defer-task buys nothing over checking in again shortly.
const BLOCKED_WAITING_MIN_ELAPSED_MS = 3 * 60 * 1000;

const AGENT_FS_UPLOAD_HINT =
  "Upload the file with `agent-fs write <path> --file <local>` and attach or cite that drive path as kind agent-fs.";
// A citation can point at a file that lives on another drive. Copying it into
// this drive would fork the document, so name the link form instead.
const AGENT_FS_OTHER_DRIVE_HINT =
  'To cite a file that lives on another drive, use kind "url" with its full link.';

type AgentFsPointer = {
  name: string;
  path: string;
  orgId?: string;
  driveId?: string;
  source: object;
  what: string;
  /** Extra guidance appended to a failed lookup's refusal. */
  hint?: string;
};

/**
 * Only the assigned agent may write a task's progress, status, or artifacts
 * (`task.progress.write`). Workflow siblings see each other's task ids in
 * their prompt, and a worker once completed a sibling's task with its own
 * report. Leads keep cross-task writes (the task-citations suite pins lead
 * completion of a worker task); unassigned tasks stay writable, matching
 * `POST /api/tasks/:id/finish`. Returns the refusal message, naming the
 * caller's own task so it can retry.
 */
async function foreignTaskWriteError(
  caller: { id: string; isLead?: boolean },
  task: { id: string; agentId?: string | null },
  sourceTaskId: string | undefined,
): Promise<string | undefined> {
  const decision = can({
    principal: { kind: "agent", agentId: caller.id, isLead: caller.isLead === true },
    verb: "task.progress.write",
    resource: { kind: "task", taskId: task.id, agentId: task.agentId },
    source: "mcp",
  });
  if (decision.allow) return undefined;
  const sourceTask = sourceTaskId ? await getTaskById(sourceTaskId) : null;
  const ownTask =
    sourceTask?.agentId === caller.id ? sourceTask : await getAgentCurrentTask(caller.id);
  const retry = ownTask
    ? ` Your own task is "${ownTask.id}"; call store-progress with that taskId.`
    : " You have no in-progress task.";
  return `Task "${task.id}" is assigned to another agent; only its assignee may store progress on it. Nothing was written.${retry}`;
}

export const storeProgressOutputSchema = swarmToolOutputSchema({
  // Bounded confirmation only. The handler keeps the full task row internally
  // for completion memory, raters, and follow-up creation, but never echoes it
  // across the MCP boundary.
  task: z
    .looseObject({
      id: z.string(),
      status: AgentTaskStatusSchema,
      finishedAt: z.string().optional(),
    })
    .optional(),
  // Plain string, NOT .uuid(): agents may join with custom IDs (AGENT_ID env /
  // join-swarm agentId), and a UUID constraint here makes the response fail MCP
  // output validation after the handler already ran.
  yourAgentId: z.string().optional(),
  wasNoOp: z
    .boolean()
    .optional()
    .describe(
      "True when the call was a no-op because the task was already in a terminal state (completed/failed/cancelled). First-call-wins.",
    ),
  wasForcedOverwrite: z
    .boolean()
    .optional()
    .describe(
      "True when force: true replaced output and/or failureReason on an already-terminal task without replaying completion side effects.",
    ),
  blockedWaitingElapsedMs: z
    .number()
    .optional()
    .describe(
      "Present only when this progress text reads as blocked-waiting: milliseconds since the task's prior update. Drives the store-progress nudge toward defer-task.",
    ),
  linked: z
    .looseObject({ total: z.number(), links: z.array(z.string()) })
    .optional()
    .describe("On completion: what the swarm linked to this task, at most 10."),
  aboutRejected: z
    .array(z.string())
    .optional()
    .describe("Entries of `about` that were not linked."),
  nothingLinked: z
    .boolean()
    .optional()
    .describe("First update of a task a person asked for, with no link yet. Drives the nudge."),
  learning: z
    .looseObject({
      status: z.string().optional(),
      key: z.string().optional(),
      memoryId: z.string().optional(),
      workstream: z.string().optional(),
      similarity: z.number().optional(),
      error: z.string().optional(),
      noiseFloor: z.string().optional(),
    })
    .optional()
    .describe(
      "Present when the call carried a learning: stored, replayed (same text already stored for this task), duplicate (an existing swarm memory at key/memoryId says the same; similarity is the raw cosine), or failed with error. A failed learning rejected as noise also carries noiseFloor: too-short or repeats-progress.",
    ),
});

function learningSentence(result: TaskLearningResult): string {
  if (result.status === "stored") return `Learning stored at ${result.key}.`;
  if (result.status === "replayed") return `Learning already stored at ${result.key}; skipped.`;
  if (result.status === "duplicate") {
    return `Learning not stored: it matches ${result.key} (similarity ${result.similarity}).`;
  }
  return `Learning not stored: ${result.error}.`;
}

/**
 * What agents see for `about`. The parser takes any value, so a bad entry never refuses the
 * update: `linkProgress` checks each one and reports it.
 */
const ABOUT_JSON_SCHEMA = {
  type: "array",
  items: {
    type: "object",
    properties: { url: { type: "string" }, kind: { type: "string" }, ref: { type: "string" } },
  },
} as const;

/**
 * Flat MCP input shape for attachments. Its JSON schema is about a third of the
 * size of the discriminated union, and every API call carries it. The handler
 * parses each item again with AttachmentInputSchema.
 */
const AttachmentWireSchema = z.object({
  kind: z.enum(["agent-fs", "url", "shared-fs", "page"]),
  name: z.string().describe("Display name"),
  // Pointer fields belong to one kind each. AttachmentInputSchema validates them
  // per kind in the handler and strips the ones of other kinds, as on main.
  path: z.unknown().optional().describe("agent-fs or shared-fs path"),
  url: z.unknown().optional().describe("url kind"),
  pageId: z.unknown().optional().describe("page kind"),
  orgId: z.unknown().optional().describe("agent-fs org; with driveId"),
  driveId: z.unknown().optional(),
  intent: z.string().optional().describe("Why it exists"),
  description: z.string().optional(),
  isPrimary: z.boolean().optional(),
  mimeType: z.string().optional(),
  sizeBytes: z.number().int().min(0).optional(),
  sha256: z.string().optional(),
  providerId: z.string().optional(),
  providerKey: z.string().optional(),
  capabilities: z.record(z.string(), z.unknown()).optional(),
});

export const registerStoreProgressTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "store-progress",
    {
      title: "Store task progress",
      description:
        "Stores the progress of a specific task. Can also mark task as completed, failed, or skipped, which will set the agent back to idle. Use skipped only when the work is not yours to handle, such as a Slack thread message addressed to someone else; never skip an explicit @mention of you or work assigned to you. When a live child task you created continues the work, complete with chainedTaskId so the lead is not woken for this step.",
      annotations: { idempotentHint: true },

      inputSchema: z.object({
        taskId: z
          .uuid()
          .optional()
          .describe(
            "Full task UUID. Defaults to the caller-owned task in X-Source-Task-Id; required outside task context.",
          ),
        progress: z.string().optional().describe("The progress update to store."),
        status: z
          .enum(["completed", "failed", "skipped", "in_progress", "pending"])
          .optional()
          .describe(
            "Set to 'completed' or 'failed' to finish the task. Set 'skipped' to end a task that is not yours to handle (a Slack thread message addressed to someone else, or one you have nothing to add to); it posts nothing to the thread, creates no follow-up, and needs a one-line reason in failureReason. Never skip an explicit @mention of you or work assigned to you. 'in_progress' and 'pending' store progress only and do not change task status.",
          ),
        output: z
          .string()
          .optional()
          .describe(
            `The task result (used when completing). For Slack-originated tasks, this is published verbatim in the thread's outcome card. Keep free-text output under 120 words by default. Name the result and every artifact link, plus any IDs the human needs. Link documents instead of inlining them; omit process narration, transcripts, and restatements of the brief. ${LINK_WRITING_RULE} Exceed the target only when requested depth, enumerated results, essential evidence, caveats, or instructions require it, or when the task's outputSchema requires longer output. When the task carries an outputSchema, output must be JSON matching it.`,
          ),
        failureReason: z
          .string()
          .optional()
          .describe(
            "The reason for failure (used when failing), or the one-line reason for a skip (required with status 'skipped').",
          ),
        questions: z
          .array(
            z.object({
              id: z.string(),
              type: z.enum(["text", "boolean", "single-select"]),
              label: z.string(),
              options: z.array(z.object({ value: z.string(), label: z.string() })).optional(),
            }),
          )
          .optional()
          .describe(
            "With status 'completed': questions for a person about what happens next. The task is done; an answer starts a follow-up task. No answer does nothing.",
          ),
        attachments: z
          .array(AttachmentWireSchema)
          .max(20)
          .optional()
          .describe(
            "Pointers to artifacts (no inline data: upload to agent-fs first). Accumulates across calls; de-duped by sha256 or (kind, pointer, name). agent-fs pointers must exist in the drive or the call is refused. shared-fs is a worker-volume path people cannot open: upload it with `agent-fs write <path> --file <local>` and attach kind agent-fs.",
          ),
        citations: z
          .array(CitationInputSchema)
          .max(MAX_TASK_CITATIONS)
          // Keep invalid or oversized citation batches from rejecting task updates.
          .catch([])
          .optional()
          .describe(
            "Sources for factual claims the reader cannot see, 1-2, upserted by index. Reference each with [citation:N] in output, or set general: true. Set verifies to the claim a check proves (CI run, fetch, screenshot). An agent-fs ref is a drive path that must exist (never a worker-disk path) or the call is refused. A refused completion lists the problems.",
          ),
        about: z
          .unknown()
          .optional()
          .meta({
            ...ABOUT_JSON_SCHEMA,
            description:
              "What this work is about, when the swarm cannot see it, as {url} or {kind, ref}: a PR url, or a customer row as kind app-row, ref <appId>/<model>/<rowId>. What you make, change, attach or cite is linked for you. More in the links skill.",
          }),
        uiSpec: TaskUiSpecInputSchema.optional().describe(
          "Optional rich card next to output. See the ui-spec skill.",
        ),
        learning: z
          .union([
            z.string(),
            z.object({
              text: z.string(),
              workstream: z.string().optional(),
              tags: z.array(z.string()).optional(),
            }),
          ])
          .optional()
          .describe(
            `A lesson to keep. Add one only when it would change how the next agent works: a gotcha, a dead end, a pattern that worked. Line 1 of text is the title. Line 2 is the rule, as "When X, do Y"; evidence goes after it, since recall shows only the first 300 characters. Not a learning: a status or pass/fail line, a restatement of this call's progress or output, text already in a skill, a claim you did not verify. Text under ${LEARNING_MIN_CHARS} characters, or contained in this call's progress or output, is rejected. Stored as a swarm memory at /learnings/<workstream>/<slug>, tagged "learning" and tied to this task. Expires after ${LEARNING_TTL_DAYS} days. At most ~500 tokens and ${LEARNING_MAX_TAGS} kebab tags. workstream defaults to the task's repo name, else "general". Send it on or before the completing call: a call on a finished task stores nothing. A failed learning write is reported in the result and never blocks the progress update.`,
          ),
        persistMemory: z
          .boolean()
          .optional()
          .describe(
            "Persist task_completion memory for automatic/recurring tasks (manual tasks persist by default).",
          ),
        chainedTaskId: z
          .uuid()
          .optional()
          .describe(
            "With status 'completed': id of a live child task you created with parentTaskId = this task. Skips the lead follow-up; if the checks fail, the normal follow-up is made.",
          ),
        force: z
          .boolean()
          .optional()
          .describe(
            "Overwrite output/failureReason of an already-terminal task; no side effects replay.",
          ),
        claimEpoch: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Claim epoch from dispatch; rejects stale writes."),
        // Phase 11: `costData` removed. The harness adapter is the sole
        // writer of `session_costs` (see POST /api/session-costs in the
        // runner). If a payload still includes the field, Zod's
        // `unknownKeys` default drops it silently.
      }),
      outputSchema: storeProgressOutputSchema,
    },
    async (
      {
        taskId: requestedTaskId,
        progress,
        status: requestedStatus,
        output,
        failureReason,
        attachments: wireAttachments,
        questions,
        citations,
        about,
        uiSpec,
        learning,
        persistMemory,
        chainedTaskId,
        force,
        claimEpoch,
      },
      requestInfo,
      _meta,
    ) => {
      if (!requestInfo.agentId) {
        return toolErr('Agent ID not found. The MCP client should define the "X-Agent-ID" header.');
      }

      // The MCP input is a flat object for a smaller schema; the server keeps
      // the strict per-kind rules of AttachmentInputSchema.
      let attachments: AttachmentInput[] | undefined;
      if (wireAttachments) {
        const parsedAttachments = z.array(AttachmentInputSchema).safeParse(wireAttachments);
        if (!parsedAttachments.success) {
          return toolErr(
            `Invalid attachments: ${z.prettifyError(parsedAttachments.error)} The task was not changed.`,
          );
        }
        attachments = parsedAttachments.data;
      }

      const taskId = requestedTaskId ?? requestInfo.sourceTaskId;
      if (!taskId || !z.uuid().safeParse(taskId).success) {
        return toolErr("Supply taskId as the full task UUID; no valid task context is available.");
      }
      if (!requestedTaskId) {
        const contextTask = await getTaskById(taskId);
        if (!contextTask || contextTask.agentId !== requestInfo.agentId) {
          return toolErr("Omitted taskId requires a source task assigned to the calling agent.");
        }
      }
      const status =
        requestedStatus === "completed" ||
        requestedStatus === "failed" ||
        requestedStatus === "skipped"
          ? requestedStatus
          : undefined;
      const skipReason = status === "skipped" ? skipReasonFrom(failureReason, output) : undefined;
      if (status === "skipped") {
        if (!skipReason) {
          return toolErr(
            'Status "skipped" needs a one-line reason in failureReason. The task was not changed.',
          );
        }
      }

      // Stock Claude occasionally puts the next tool parameter inside output.
      // Strip the leaked tail before validation/persistence; recovered pointers
      // must still pass the ordinary attachment schema and verification below.
      const leakedParameter = output?.match(
        /(?:<\/(?:output|parameter)>\s*)?<parameter name="([a-zA-Z_]+)">\s*([\s\S]*)$/,
      );
      if (leakedParameter) {
        output = output?.slice(0, leakedParameter.index);
        let recovered = false;
        if (leakedParameter[1] === "attachments") {
          try {
            const parsed = z
              .array(AttachmentInputSchema)
              .max(20)
              .safeParse(JSON.parse(leakedParameter[2]!.replace(/\s*<\/parameter>\s*$/, "")));
            if (parsed.success && (attachments?.length ?? 0) + parsed.data.length <= 20) {
              attachments = [...(attachments ?? []), ...parsed.data];
              recovered = true;
            }
          } catch {
            // Malformed JSON must not prevent saving the cleaned task result.
          }
        }
        if (!recovered) {
          console.warn(
            `[store-progress] Stripped malformed output tail for task ${taskId}; parameter ${leakedParameter[1]} was not recovered.`,
          );
        }
      }

      // Verify agent-fs pointers before opening the write transaction. The
      // registering agent's resolved config selects both credentials and the
      // exact org/drive; never let the provider fall back to a personal drive.
      // Keeping the resolved scope per input also guarantees the verified pair
      // is the pair persisted below.
      // An agent-fs citation that renders a link gets the same check: a link
      // to a path that is not in the drive opens "File not found".
      const agentFsScopes = new Map<object, { orgId: string; driveId: string }>();
      const agentFsPointers: AgentFsPointer[] = [
        ...(attachments ?? []).flatMap((a) =>
          a.kind === "agent-fs" ? [{ ...a, source: a, what: `attachment "${a.name}"` }] : [],
        ),
        ...(citations ?? []).flatMap((c) =>
          c.kind === "agent-fs" && buildCitationUrl(c)
            ? [
                {
                  name: c.label ?? c.ref,
                  path: c.ref,
                  source: c,
                  what: `citation ${c.index}`,
                  hint: AGENT_FS_OTHER_DRIVE_HINT,
                },
              ]
            : [],
        ),
      ];
      if (agentFsPointers.length > 0) {
        // Validate the caller and target before an agent-fs lookup. Otherwise a
        // forged X-Agent-ID or unknown task could use this tool as a file-existence
        // oracle through the API-owned agent-fs credential fallback.
        const caller = await getAgentById(requestInfo.agentId);
        if (!caller) {
          return toolErr(
            `Agent with ID "${requestInfo.agentId}" not found in the swarm, register before storing task progress.`,
          );
        }
        const target = await getTaskById(taskId);
        if (!target) {
          return toolErr(`Task with ID "${taskId}" not found.`);
        }
        const foreignError = await foreignTaskWriteError(caller, target, requestInfo.sourceTaskId);
        if (foreignError) return toolErr(foreignError);
        const preEffectiveClaimEpoch =
          (requestInfo.sourceTaskId === taskId ? requestInfo.taskClaimEpoch : undefined) ??
          claimEpoch;
        const preCurrentEpoch = target.claimEpoch ?? 0;
        if (
          (preEffectiveClaimEpoch !== undefined && preEffectiveClaimEpoch !== preCurrentEpoch) ||
          ((target.reopenCount ?? 0) > 0 && preEffectiveClaimEpoch !== preCurrentEpoch)
        ) {
          return toolErr(
            `Stale task claim epoch for task "${taskId}": expected ${preCurrentEpoch}, got ${preEffectiveClaimEpoch ?? "none"}.`,
          );
        }

        const configs = await getResolvedConfig(requestInfo.agentId ?? undefined);
        const configValue = (key: string) => configs.find((c) => c.key === key)?.value?.trim();
        const defaultOrgId = configValue("AGENT_FS_DEFAULT_ORG_ID");
        const defaultDriveId = configValue("AGENT_FS_DEFAULT_DRIVE_ID");
        const apiUrl = configValue("AGENT_FS_API_URL") || process.env.AGENT_FS_API_URL?.trim();
        // Only the agent's own agent-scoped key: a global row or the API env key
        // would verify as a different agent-fs identity (see agent-fs-identity.ts).
        const [ownKey] = await getSwarmConfigs({
          scope: "agent",
          scopeId: caller.id,
          key: "AGENT_FS_API_KEY",
        });
        const apiKey = ownKey?.value?.trim();

        for (const pointer of agentFsPointers) {
          const hasExplicitScope = Boolean(pointer.orgId || pointer.driveId);
          const orgId = (hasExplicitScope ? pointer.orgId : defaultOrgId)?.trim();
          const driveId = (hasExplicitScope ? pointer.driveId : defaultDriveId)?.trim();
          if (!orgId || !driveId) {
            return toolErr(
              `Agent-fs ${pointer.what} cannot be verified: both orgId and driveId must resolve from the attachment or the registering agent's config. No attachment was registered and task state was unchanged.`,
            );
          }
          agentFsScopes.set(pointer.source, { orgId, driveId });
        }

        if (!apiUrl || !apiKey) {
          return toolErr(
            "Agent-fs attachments and citations cannot be verified because the registering agent has no agent-fs API URL or no AGENT_FS_API_KEY of its own (agent scope). No attachment was registered and task state was unchanged.",
          );
        }

        const firstScope = agentFsScopes.get(agentFsPointers[0]!.source);
        if (!firstScope) {
          return toolErr("Agent-fs attachment scope resolution failed.");
        }
        const provider = new AgentFsProvider({ apiUrl, apiKey, ...firstScope });
        const verificationErrors = await Promise.all(
          agentFsPointers.map(async (pointer) => {
            const scope = agentFsScopes.get(pointer.source);
            if (!scope) return "Agent-fs attachment scope resolution failed.";
            try {
              await provider.head({
                taskId,
                name: pointer.name,
                key: pointer.path,
                ...scope,
              });
              return undefined;
            } catch (error) {
              const detail = scrubSecrets(error instanceof Error ? error.message : String(error));
              return `Agent-fs ${pointer.what} does not resolve at orgId=${scope.orgId}, driveId=${scope.driveId}, path=${pointer.path}: ${detail}. ${AGENT_FS_UPLOAD_HINT}${pointer.hint ? ` ${pointer.hint}` : ""}`;
            }
          }),
        );
        const verificationError = verificationErrors.find((error) => error !== undefined);
        if (verificationError) {
          return toolErr(
            `${verificationError} No attachment was registered and task state was unchanged.`,
          );
        }
      }

      // What the committed attempt decided about the learning and the uiSpec.
      // Each attempt writes a fresh object, so a replayed attempt (decision D6)
      // never reads the rolled-back attempt's values.
      let decided: {
        learningWrite?: Promise<TaskLearningResult>;
        /** A sentence about the uiSpec, appended to a successful result message. */
        uiSpecNote?: string;
        /** The caller may write to the task, also when its completion is refused. */
        accepted?: boolean;
        /** An update of a live task that a person asked for. */
        mayNudgeLinks?: boolean;
      } = {};
      // The full script-action checks (allowlist, scripts, args schemas) run
      // here, before the BEGIN IMMEDIATE below, so they never hold the write
      // lock. The transaction re-checks only the pins, with bounded work, so a
      // pin removed in between refuses the card instead of storing it.
      const uiSpecScriptIssues =
        uiSpec && status === "completed" && isEnvFlagEnabled("UI_SPEC_ENABLED", true)
          ? await scriptActionIssues(uiSpec.actions)
          : [];

      const result = await getStorage().transaction(async () => {
        const attempt: typeof decided = {};
        // tx-replay-safe: a fresh object per attempt replaces the previous attempt's
        decided = attempt;
        const agent = await getAgentById(requestInfo.agentId ?? "");

        if (!agent) {
          return {
            success: false,
            message: `Agent with ID "${requestInfo.agentId}" not found in the swarm, register before storing task progress.`,
          };
        }

        const existingTask = await getTaskById(taskId);

        if (!existingTask) {
          return {
            success: false,
            message: `Task with ID "${taskId}" not found.`,
          };
        }

        const foreignError = await foreignTaskWriteError(
          agent,
          existingTask,
          requestInfo.sourceTaskId,
        );
        if (foreignError) {
          return { success: false, message: foreignError };
        }

        const effectiveClaimEpoch =
          (requestInfo.sourceTaskId === existingTask.id ? requestInfo.taskClaimEpoch : undefined) ??
          claimEpoch;
        const currentEpoch = existingTask.claimEpoch ?? 0;
        const staleEpoch =
          (effectiveClaimEpoch !== undefined && effectiveClaimEpoch !== currentEpoch) ||
          ((existingTask.reopenCount ?? 0) > 0 && effectiveClaimEpoch !== currentEpoch);
        if (staleEpoch) {
          return {
            success: false,
            message: `Stale task claim epoch for task "${taskId}": expected ${currentEpoch}, got ${effectiveClaimEpoch ?? "none"}.`,
            task: existingTask,
          };
        }

        let updatedTask = existingTask;
        const isTerminal = isTerminalTaskStatus(existingTask.status);
        attempt.accepted = true;
        attempt.mayNudgeLinks =
          Boolean(progress) && !status && !isTerminal && Boolean(existingTask.requestedByUserId);
        // This call's own status can finish the task even though existingTask
        // (its state before this call) is not yet terminal — gate on both so a
        // completing call carrying blocked-waiting-shaped text (e.g. "awaiting
        // review") never nudges toward defer-task.
        const goingTerminal = status !== undefined && isTerminalTaskStatus(status);

        // Computed against the task's state as of BEFORE this call's update,
        // so "elapsed" reads as time since the prior check-in, not zero.
        let blockedWaitingElapsedMs: number | undefined;
        if (progress && !isTerminal && !goingTerminal && BLOCKED_WAITING_PATTERN.test(progress)) {
          const referenceIso = existingTask.lastUpdatedAt ?? existingTask.createdAt;
          if (referenceIso) {
            const elapsed = Date.now() - new Date(referenceIso).getTime();
            // Below the floor, a sub-minute check-in reads as "blocked" purely
            // from noise, and defer-task buys nothing over just checking in
            // again shortly — so treat it as not blocked-waiting yet.
            if (elapsed >= BLOCKED_WAITING_MIN_ELAPSED_MS) {
              blockedWaitingElapsedMs = elapsed;
            }
          }
        }

        // Attachments — pointer-based, append-only. Insert each row inside
        // this transaction; the helper dedups by sha256 (when present) or by
        // (kind, pointer, name), so idempotent re-calls don't fan out
        // duplicates. Run BEFORE the terminal-status short-circuit: smoke
        // tests and post-completion artifact uploads target already-completed
        // tasks, and the schema explicitly documents that attachments "may be
        // sent on any call (progress or completion) and accumulate across
        // calls." Status writes still no-op on terminal tasks (see below);
        // attachment writes don't change task state, so they're safe to
        // accept on any status.
        if (attachments && attachments.length > 0) {
          for (const a of attachments) {
            let orgId = a.kind === "agent-fs" ? a.orgId : undefined;
            let driveId = a.kind === "agent-fs" ? a.driveId : undefined;
            if (a.kind === "agent-fs") {
              const verifiedScope = agentFsScopes.get(a);
              orgId = verifiedScope?.orgId;
              driveId = verifiedScope?.driveId;
            }

            await insertTaskAttachment({
              taskId,
              agentId: requestInfo.agentId ?? null,
              name: a.name,
              kind: a.kind,
              url: a.kind === "url" ? a.url : undefined,
              path: a.kind === "agent-fs" || a.kind === "shared-fs" ? a.path : undefined,
              pageId: a.kind === "page" ? a.pageId : undefined,
              providerId: a.providerId ?? (a.kind === "agent-fs" ? "agent-fs" : undefined),
              providerKey: a.providerKey ?? (a.kind === "agent-fs" ? a.path : undefined),
              capabilities: a.capabilities,
              orgId,
              driveId,
              mimeType: a.mimeType,
              sizeBytes: a.sizeBytes,
              sha256: a.sha256,
              intent: a.intent,
              description: a.description,
              isPrimary: a.isPrimary,
            });
          }
        }

        // A lead may update another agent's task (see foreignTaskWriteError),
        // but only the assigned agent may author sources. Check under the same
        // transaction as the upsert, including for terminal tasks. Ignore an
        // unauthorized batch so citations never block the task update itself.
        if (citations?.length && existingTask.agentId === agent.id) {
          await upsertTaskCitations(taskId, citations);
        }

        // A finished task takes no new writes, learnings included.
        if (learning && isTerminal) {
          attempt.learningWrite = Promise.resolve({
            status: "failed",
            error: "the task is already finished; use memory-store",
          });
        } else if (learning) {
          // Post-commit, so a rolled-back progress write never leaves a learning
          // behind, and a failed learning write never rolls back the progress.
          attempt.learningWrite = new Promise((resolve) => {
            getStorage().afterCommit(() =>
              storeTaskLearning({
                agentId: agent.id,
                isLead: agent.isLead === true,
                task: existingTask,
                learning,
                sameCall: { progress, output },
              }).then(resolve, (err) =>
                resolve({ status: "failed", error: scrubSecrets(String(err)) }),
              ),
            );
          });
        }

        // Idempotency guard: short-circuit terminal-status writes (completed/failed)
        // BEFORE any side-effects fire (event emission, memory write, follow-up task,
        // business-use ensure). Without this, a multi-session race causes duplicate
        // follow-up tasks to lead, vector index pollution, and spurious BU events.
        // First-call-wins by default: existing result text / finishedAt are preserved.
        // A caller may explicitly force a text-only correction; that path returns
        // before every terminal side effect and deliberately leaves all lifecycle
        // fields untouched.
        const terminalResultGuard = await guardTerminalTaskResultWrite(existingTask, {
          status,
          ...(status === "skipped" ? { failureReason: skipReason } : { output, failureReason }),
          force,
        });
        if (terminalResultGuard.handled) {
          return terminalResultGuard;
        }

        // Update progress if provided (with deduplication)
        // Skip for tasks already in a terminal state to prevent zombie revival
        if (progress && !isTerminal) {
          // Skip if same progress text was set within the last 5 minutes
          const isDuplicate =
            existingTask.progress === progress &&
            existingTask.lastUpdatedAt &&
            Date.now() - new Date(existingTask.lastUpdatedAt).getTime() < 5 * 60 * 1000;

          if (!isDuplicate) {
            const result = await updateTaskProgress(taskId, progress);
            if (result) updatedTask = result;
          }
        }

        // Validate structured output against outputSchema if present
        if (status === "completed") {
          const outputValidationError = getTaskOutputValidationError(
            existingTask.outputSchema,
            output,
          );
          if (outputValidationError) {
            return { success: false, message: outputValidationError };
          }
        }

        // Citation accuracy and verification: refuse the first completion whose
        // citations do not match the output, or whose done/fixed/live claim cites
        // no verification, so the author fixes it while the context is fresh.
        // Both checks report together and share one refusal per task, so a
        // problem the author cannot repair never strands the task.
        // Progress, attachments, and citations from this call still commit.
        if (status === "completed" && existingTask.agentId === agent.id) {
          const text = output ?? existingTask.output ?? "";
          const taskCitations = await getTaskCitations(taskId, { withVerifies: true });
          const issues = taskCitations.length ? taskCitationIssues(text, taskCitations) : undefined;
          const problems = issues
            ? [
                ...issues.missingEntries.map(
                  (index) => `[citation:${index}] is in the output but has no citation entry.`,
                ),
                ...issues.invalid.map(
                  ({ index, reason }) => `Citation ${index} fails validation: ${reason}.`,
                ),
                ...issues.unreferenced.map(
                  (index) =>
                    `Citation ${index} is not referenced in the output; add [citation:${index}] where it supports a claim, or set general: true if it backs the whole answer.`,
                ),
              ]
            : [];
          // A done/fixed/live claim needs a verification: a renderable citation
          // with a non-blank `verifies`. Schema output is not prose.
          const claim =
            existingTask.outputSchema || !isCitationVerifiesEnabled() ? null : doneClaim(text);
          const unverifiedClaim =
            claim &&
            !taskCitations.some((entry) => citationVerifies(entry) && !citationDropReason(entry))
              ? claim
              : null;
          if (
            (problems.length || unverifiedClaim) &&
            !(await hasTaskCitationCheckRefusal(taskId)) &&
            !(await hasTaskVerificationCheckRefusal(taskId))
          ) {
            if (problems.length) {
              await createLogEntry({
                eventType: "task_citation_check_refused",
                agentId: agent.id,
                taskId,
                newValue: problems.join("\n"),
              });
            }
            if (unverifiedClaim) {
              await createLogEntry({
                eventType: "task_verification_check_refused",
                agentId: agent.id,
                taskId,
                newValue: unverifiedClaim,
              });
            }
            const sections = [
              ...(problems.length
                ? [
                    `Citations do not match the output. Fix these (resend citations by index to correct them):\n- ${problems.join("\n- ")}`,
                  ]
                : []),
              ...(unverifiedClaim
                ? [
                    `The output claims "${unverifiedClaim}" with no verification. Add a citation with \`verifies\` naming the check you ran this task (CI run on the head SHA, HTTP fetch, screenshot), or write "not yet verified" instead.`,
                  ]
                : []),
            ];
            return {
              success: false,
              task: existingTask,
              message: `Completion refused. The task stays ${existingTask.status}. ${sections.join("\n")}\nThen call store-progress with status "completed" again. This check refuses once per task; the next completion is accepted and unfixed citations are dropped or listed under "General sources".`,
            };
          }
        }

        // uiSpec: stored only with a completion, and only when the flag is on.
        // An invalid spec refuses the first completion, like citations above.
        let uiSpecToStore: Parameters<typeof upsertTaskUiSpec>[1] | undefined;
        if (uiSpec && !isEnvFlagEnabled("UI_SPEC_ENABLED", true)) {
          attempt.uiSpecNote = "uiSpec ignored: UI_SPEC_ENABLED is off.";
        } else if (uiSpec && status !== "completed") {
          attempt.uiSpecNote = 'uiSpec is stored only with status "completed".';
        } else if (uiSpec) {
          // Script actions are checked first, so a bad one uses the same single refusal.
          const scriptIssues =
            uiSpecScriptIssues.length > 0
              ? uiSpecScriptIssues
              : await scriptActionPinIssues(uiSpec.actions);
          const validation =
            scriptIssues.length > 0
              ? { ok: false as const, issues: scriptIssues }
              : validateTaskUiSpec(uiSpec, {
                  taskId,
                  actionsEnabled: isEnvFlagEnabled("UI_SPEC_ACTIONS_ENABLED", true),
                });
          if (validation.ok) {
            uiSpecToStore = {
              spec: validation.spec,
              ...(validation.actions ? { actions: validation.actions } : {}),
              fallbackText: validation.fallbackText,
            };
          } else if (!(await hasTaskUiSpecCheckRefusal(taskId))) {
            await createLogEntry({
              eventType: "task_ui_spec_check_refused",
              agentId: agent.id,
              taskId,
              newValue: validation.issues.join("\n"),
            });
            return {
              success: false,
              task: existingTask,
              message: `Completion refused: uiSpec is not valid. The task stays ${existingTask.status}. Fix these, then call store-progress again:\n- ${validation.issues.join("\n- ")}\nThis check refuses once per task; the next completion is accepted without the spec.`,
            };
          } else {
            attempt.uiSpecNote = `uiSpec dropped: ${validation.issues[0]}`;
          }
        }

        // Handle status change
        if (status === "completed") {
          const result = await completeTask(taskId, output, { statusKind: "agent" });
          if (result && uiSpecToStore) await upsertTaskUiSpec(taskId, uiSpecToStore);
          if (result) {
            updatedTask = result;

            // afterCommit: the transaction can still roll back (e.g. a later
            // capacity update throws) — business-use must not be told the
            // task completed for a write that never landed.
            getStorage().afterCommit(() => {
              ensure({
                id: "completed",
                flow: "task",
                runId: taskId,
                depIds: existingTask.wasPaused ? ["started", "resumed"] : ["started"],
                data: {
                  taskId,
                  agentId: existingTask.agentId,
                  previousStatus: existingTask.status,
                  hasOutput: !!output,
                },
                validator: (data) => data.previousStatus === "in_progress",
                // biome-ignore lint/correctness/noEmptyPattern: data unused, ctx needed
                filter: ({}, ctx) => ctx.deps.length > 0,
                conditions: [{ timeout_ms: 3_600_000 }], // 1 hour
              });
            });

            if (existingTask.agentId) {
              // Derive status from capacity instead of always setting idle
              await updateAgentStatusFromCapacity(existingTask.agentId);
            }
          }
        } else if (status === "failed") {
          const result = await failTask(taskId, failureReason ?? "Unknown failure", {
            statusKind: "agent",
          });
          if (result) {
            updatedTask = result;

            // afterCommit: mirrors the "completed" branch above — dropped if
            // this transaction rolls back.
            getStorage().afterCommit(() => {
              ensure({
                id: "failed",
                flow: "task",
                runId: taskId,
                depIds: existingTask.wasPaused ? ["started", "resumed"] : ["started"],
                data: {
                  taskId,
                  agentId: existingTask.agentId,
                  previousStatus: existingTask.status,
                  failureReason: failureReason ?? "Unknown failure",
                },
                validator: (data) => data.previousStatus === "in_progress",
                // biome-ignore lint/correctness/noEmptyPattern: data unused, ctx needed
                filter: ({}, ctx) => ctx.deps.length > 0,
                conditions: [{ timeout_ms: 3_600_000 }], // 1 hour
              });
            });

            if (existingTask.agentId) {
              // Derive status from capacity instead of always setting idle
              await updateAgentStatusFromCapacity(existingTask.agentId);
            }
          }
        } else if (status === "skipped") {
          const result = await skipTask(taskId, skipReason!, { statusKind: "agent" });
          if (result) {
            updatedTask = result;
            if (existingTask.agentId) {
              await updateAgentStatusFromCapacity(existingTask.agentId);
            }
          }
        } else {
          // Progress update - ensure status reflects current load
          if (existingTask.agentId) {
            await updateAgentStatusFromCapacity(existingTask.agentId);
          }
        }

        // Phase 11: removed the per-call `session_costs` insert. The harness
        // adapter is the sole writer of cost rows now (via the runner's
        // `POST /api/session-costs`); store-progress historically wrote a
        // duplicate row keyed `mcp-<taskId>-<ts>` whenever an agent
        // hallucinated a `costData` payload.

        return {
          success: true,
          message: status
            ? `Task "${taskId}" marked as ${status}.`
            : `Progress stored for task "${taskId}".`,
          task: updatedTask,
          blockedWaitingElapsedMs,
        };
      });

      const shouldRunTerminalSideEffects =
        (status === "completed" || status === "failed") &&
        result.success &&
        result.task &&
        !("wasNoOp" in result && result.wasNoOp) &&
        !("wasForcedOverwrite" in result && result.wasForcedOverwrite);

      // Post-commit terminal side effects (completion memory, server raters,
      // lead follow-up). Shared with `defer-task` — see
      // src/tasks/task-terminal-effects.ts. Skipped on no-op (idempotent
      // re-call on a terminal task) and on forced text-only overwrites, so a
      // replay never duplicates memories or follow-up tasks.
      if (shouldRunTerminalSideEffects && (status === "completed" || status === "failed")) {
        await runTaskTerminalEffects({
          task: result.task!,
          status,
          output,
          failureReason,
          agentId: requestInfo.agentId,
          persistMemory,
          ...(status === "completed" && chainedTaskId ? { chainedTaskId } : {}),
        });
      }

      // runTaskTerminalEffects above is completed/failed only: a skip posts
      // nothing and only swaps the trigger message's reaction.
      const skipWasFresh =
        status === "skipped" &&
        result.success &&
        result.task?.status === "skipped" &&
        !("wasNoOp" in result && result.wasNoOp) &&
        !("wasForcedOverwrite" in result && result.wasForcedOverwrite);
      if (skipWasFresh && result.task) finalizeSkippedTaskReaction(result.task, "store-progress");

      // SPIKE (ask-stop-resume): finish with a question. The task is complete and
      // stays complete; the request only points back at it.
      let questionUrl: string | undefined;
      if (questions?.length && status === "completed" && result.success && result.task) {
        const request = await createApprovalRequest({
          id: crypto.randomUUID(),
          title: result.task.title ?? "Next step?",
          questions: questions.map((q) => ({ ...q, required: true })),
          approvers: { policy: "any" },
          sourceTaskId: result.task.id,
        });
        questionUrl = `${getAppUrl()}/approval-requests/${request.id}`;
      }

      const linkData = await linkProgress({
        taskId,
        agentId: requestInfo.agentId,
        auditSourceTaskId: requestInfo.auditSourceTaskId,
        about: decided.accepted ? about : undefined,
        hasCitations: decided.accepted === true && Boolean(citations?.length),
        completed: status === "completed" && result.success,
        mayNudge: result.success && decided.mayNudgeLinks === true,
      });
      const learningResult = await decided.learningWrite;
      const { success } = result;
      const message = [
        result.message,
        ...(learningResult ? [learningSentence(learningResult)] : []),
        ...(success && decided.uiSpecNote ? [decided.uiSpecNote] : []),
        ...(questionUrl ? [`Question posted: ${questionUrl}`] : []),
      ].join(" ");
      const task = result.task
        ? {
            id: result.task.id,
            status: result.task.status,
            ...(result.task.finishedAt ? { finishedAt: result.task.finishedAt } : {}),
          }
        : undefined;
      const data = {
        yourAgentId: requestInfo.agentId,
        ...(task ? { task } : {}),
        ...("wasNoOp" in result && result.wasNoOp ? { wasNoOp: true } : {}),
        ...("wasForcedOverwrite" in result && result.wasForcedOverwrite
          ? { wasForcedOverwrite: true }
          : {}),
        ...("blockedWaitingElapsedMs" in result &&
        typeof result.blockedWaitingElapsedMs === "number"
          ? { blockedWaitingElapsedMs: result.blockedWaitingElapsedMs }
          : {}),
        ...linkData,
        ...(learningResult ? { learning: learningResult } : {}),
      };
      const warnings = [
        ...(success && status === "completed"
          ? taskCitationWarnings(
              result.task?.output ?? output ?? "",
              await getTaskCitations(taskId, { withVerifies: true }),
            )
          : []),
        ...(success && output
          ? await vcsLinkMismatchWarnings(output, `agent:${requestInfo.agentId}`)
          : []),
        ...(success
          ? (attachments ?? [])
              .filter((a) => a.kind === "shared-fs" && a.providerId !== "local-fs")
              .map(
                (a) =>
                  `Attachment "${a.name}" is a shared-fs path on the worker volume: people cannot open it from Slack or the dashboard. ${AGENT_FS_UPLOAD_HINT}`,
              )
          : []),
      ];
      return success
        ? toolOk(message, { data, details: detailsWithData(data, warnings) })
        : toolErr(message, { data });
    },
  );
};
