/**
 * Review of replaced built-in assets (plan 1b, phase 6).
 *
 * After an upgrade preserved user copies, the Lead gets one system task. From
 * that task it requests one admin decision for each reviewed revision. The
 * server binds each question to the revision, the parent version and the exact
 * asset, in the transaction that inserts the request. A Lead restore later
 * checks that binding and the admin's recorded answer.
 *
 * Durable state is one maintenance marker (`seed_state`, kind `maintenance`).
 * It links the current review task and keeps every request binding. Bindings
 * are never pruned: a restore retry after completion or a restart still finds
 * its decision.
 *
 * An approved restore is applied from the follow-up task of its request. When
 * that follow-up ends or never arrives and the restore is not recorded, the
 * next boot or Lead registration opens one review task that resumes it with
 * the original approval request ID. A task failure never triggers a check.
 *
 * Retry bound. A Lead registers again about every 5 minutes, so each check
 * must not open a new task for a restore that always fails. The marker
 * records the work items of the current review task: `open` revisions (need
 * a request) and `resume` revisions (approved restores). The first check that
 * sees that task in a terminal status settles it one time:
 * - An `open` item is done when a pending, approved or rejected request holds
 *   its revision. A `resume` item is done when a restore record exists for it.
 *   A not-done item that is no longer live gets no count.
 * - At least one done item, any terminal status: the task made progress, so
 *   its other items stay eligible with the same count.
 * - No done item and status `completed`: each not-done `resume` item is
 *   parked at once. The Lead made its attempt and no restore was applied.
 * - No done item and another terminal status: each not-done `resume` item
 *   gets one miss. At `MAX_REVIEW_MISSES` misses the item is parked.
 * `open` items are never counted: an undecided revision stays eligible until
 * a request holds it. Each task with progress applies at least one item, so
 * the number of tasks per approved restore is bounded.
 * A task that the check cancels as a stale owner is not settled. A parked
 * revision gets no automatic resume. Its approval stays valid: the Lead can
 * still restore with the original approval request ID, and an admin can
 * restore directly.
 *
 * Generic recovery (resume follow-ups and reboot retries) must skip review
 * work (`isReplacedReviewWork`): the check starts it again, inside this bound.
 */
import { recoveryCopyName } from "@desplega/extensions/replacement-policy";
import {
  type ReplacedAsset,
  type ReplacedAssetKind,
  ReplacedAssetKindSchema,
} from "@desplega/extensions/schemas";
import * as z from "zod";
import "../../prompts/extension-templates";
import { resolveTemplate } from "../../prompts/resolver";
import { type Agent, type AgentTask, type ApproverConfig, isTerminalTaskStatus } from "../../types";
import { runWithoutRequestAuth } from "../../utils/request-auth-context";
import { scrubSecrets } from "../../utils/secret-scrubber";
import { isActiveUser } from "../access-summary";
import {
  type ApprovalRequest,
  cancelTask,
  createApprovalRequest,
  createTaskExtended,
  getAgentHeader,
  getApprovalRequestById,
  getChildTasks,
  getLeadAgent,
  getTaskById,
  getUserById,
} from "../db";
import { isRetiredExtensionAgent } from "../db/agents";
import { ADMIN_ROLE_ID } from "../rbac-roles";
import { getStorage } from "../storage";
import { readBuiltinReplacement, type SnapshotMemo } from "./assets";
import { listReplacedAssets } from "./replaced-assets";
import { ReplacedAssetError } from "./replacement-error";

export const REPLACED_REVIEW_MARKER_KEY = "builtin-replaced-review-v1";
export const REPLACED_REVIEW_TASK_TYPE = "extension-replaced-review";
export const REPLACED_REVIEW_TEMPLATE = "extensions.replaced-assets-review";
/** Same delay as the boot triage task: after the reboot sweep has run. */
export const REPLACED_REVIEW_BOOT_DELAY_MS = 90_000;

/** The only approvers of a review request: one admin, or the operator. */
export const REVIEW_APPROVERS = { roles: ["admin"], policy: "any" } as const;
const ADMIN_ROLE = "admin";
const KEEP = "keep";
const RESTORE = "restore";
/** Task type of the answer to a standalone request (`createApprovalFollowUpTask`). */
const FOLLOW_UP_TASK_TYPE = "hitl-follow-up";
const STALE_OWNER_REASON = "The assigned agent can no longer review these assets as Lead.";

const BoundQuestionSchema = z.object({
  reviewRevision: z.string().min(1),
  extensionId: z.string().min(1),
  kind: ReplacedAssetKindSchema,
  assetId: z.string().min(1),
  version: z.number().int().positive(),
});
type BoundQuestion = z.infer<typeof BoundQuestionSchema>;

const RequestBindingSchema = z.object({
  taskId: z.string().min(1),
  leadId: z.string().min(1),
  createdAt: z.string(),
  questions: z.array(BoundQuestionSchema).min(1),
});

/** The work items of one review task. The check settles them when the task ends. */
const ReviewWorkSchema = z.object({
  /** Revisions that needed a decision request. */
  open: z.array(z.string().min(1)),
  /** Revisions with an approved restore to apply. */
  resume: z.array(z.string().min(1)),
});
type ReviewWork = z.infer<typeof ReviewWorkSchema>;

const ReviewStateSchema = z.object({
  v: z.literal(1),
  taskId: z.string().min(1).nullable(),
  leadId: z.string().min(1).nullable(),
  requests: z.record(z.string(), RequestBindingSchema),
  /** Work items of the task in `taskId`. Null when settled or not recorded. */
  work: ReviewWorkSchema.nullable().default(null),
  /** Revision -> review tasks that ended without doing it. */
  misses: z.record(z.string(), z.number().int().min(0)).default({}),
});
type ReviewState = z.infer<typeof ReviewStateSchema>;

function emptyState(): ReviewState {
  return { v: 1, taskId: null, leadId: null, requests: {}, work: null, misses: {} };
}

/** Review tasks that can end without doing an item before the item is parked. */
export const MAX_REVIEW_MISSES = 3;

/** A parked revision gets no automatic review work. */
function isParked(state: ReviewState, revision: string): boolean {
  return (state.misses[revision] ?? 0) >= MAX_REVIEW_MISSES;
}

class ReviewStateError extends Error {}

/** Read the marker. A marker that does not parse fails closed. */
async function readReviewState(): Promise<ReviewState> {
  const raw = await getStorage().repos.maintenance.getState(REPLACED_REVIEW_MARKER_KEY);
  if (raw === null) return emptyState();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ReviewStateError(`The ${REPLACED_REVIEW_MARKER_KEY} marker is not valid JSON.`);
  }
  const state = ReviewStateSchema.safeParse(parsed);
  if (!state.success) {
    throw new ReviewStateError(`The ${REPLACED_REVIEW_MARKER_KEY} marker has an unknown shape.`);
  }
  return state.data;
}

async function writeReviewState(state: ReviewState): Promise<void> {
  await getStorage().repos.maintenance.setState(REPLACED_REVIEW_MARKER_KEY, JSON.stringify(state));
}

/** A request that still holds its revisions: open, or answered by a person. */
function holdsRevisions(status: ApprovalRequest["status"] | undefined): boolean {
  return status === "pending" || status === "approved" || status === "rejected";
}

/** A binding asks about at least one of these revisions. Other bindings are history. */
function touches(
  binding: { questions: BoundQuestion[] },
  revisions: { has(revision: string): boolean },
): boolean {
  return binding.questions.some((question) => revisions.has(question.reviewRevision));
}

/**
 * Revision -> the request that holds it, and the pending request IDs. Reads
 * only the bindings that ask about one of `revisions`.
 */
async function boundRevisions(
  state: ReviewState,
  revisions: ReadonlySet<string>,
): Promise<{ byRevision: Map<string, { requestId: string; status: string }>; pending: string[] }> {
  const byRevision = new Map<string, { requestId: string; status: string }>();
  const pending: string[] = [];
  for (const [requestId, binding] of Object.entries(state.requests)) {
    if (!touches(binding, revisions)) continue;
    const request = await getApprovalRequestById(requestId);
    if (!holdsRevisions(request?.status)) continue;
    if (request!.status === "pending") pending.push(requestId);
    for (const question of binding.questions) {
      byRevision.set(question.reviewRevision, { requestId, status: request!.status });
    }
  }
  return { byRevision, pending };
}

// ============================================================================
// Review task
// ============================================================================

export type ReplacedReviewTrigger = "boot" | "lead-registered";
export type ReplacedReviewOutcome = "created" | "open-task" | "no-lead" | "nothing" | "skipped";

let reviewChain: Promise<unknown> = Promise.resolve();

/**
 * Create the Lead's review task when live replacements need a decision or an
 * approved restore needs a new run. Serialized in this process; the
 * transaction serializes across processes. Without a Lead the marker stays
 * unset and a later trigger retries. Logs the outcome of every call.
 *
 * The check runs outside any request-auth frame: the request that registers a
 * Lead never becomes the author of the system task or its audit fields.
 */
export function ensureReplacedAssetsReview(
  trigger: ReplacedReviewTrigger,
): Promise<ReplacedReviewOutcome> {
  return runWithoutRequestAuth(() => {
    const run = reviewChain
      .then(() => runWithoutRequestAuth(() => ensureReviewOnce(trigger)))
      .then(
        (outcome) => {
          console.log(`[extensions] Replaced-asset review check ${trigger}: ${outcome}`);
          return outcome;
        },
        (err: unknown) => {
          console.error(
            `[extensions] Replaced-asset review check ${trigger}: failed (${scrubSecrets(
              err instanceof Error ? err.message : String(err),
            )})`,
          );
          throw err;
        },
      );
    reviewChain = run.catch(() => undefined);
    return run;
  });
}

/**
 * The listed replacements that are still live at the same revision. Call it in
 * the write transaction: the listing composes catalogs outside it, and this
 * recheck reads only the database. One memo serves every read of a check.
 */
async function stillLive(
  assets: readonly ReplacedAsset[],
  snapshots: SnapshotMemo,
): Promise<ReplacedAsset[]> {
  const live: ReplacedAsset[] = [];
  for (const asset of assets) {
    const current = await readBuiltinReplacement(asset.kind, asset.assetId, { snapshots });
    if (current?.extension.id === asset.extensionId && current.revision === asset.reviewRevision) {
      live.push(asset);
    }
  }
  return live;
}

/** The Lead for a new review task, or null. Same rule as the stale-owner check. */
async function reviewLead(): Promise<{ id: string } | null> {
  const lead = await getLeadAgent();
  return lead && (await isActiveLead(lead.id)) ? lead : null;
}

/** An active Lead owns the task. Other owners never run its review work. */
async function ownedByActiveLead(task: AgentTask): Promise<boolean> {
  return !!task.agentId && (await isActiveLead(task.agentId));
}

type ResumableRestore = BoundQuestion & { approvalRequestId: string };

/** True when an admin approval authorizes this restore for the Lead. Reads only. */
async function authorizesRestore(restore: ResumableRestore, leadId: string): Promise<boolean> {
  try {
    await assertApprovedRestore(restore, leadId);
    return true;
  } catch (err) {
    if (err instanceof ReplacedAssetError) return false;
    throw err;
  }
}

/**
 * Approved restores that must run again: the admin chose restore, the
 * approval is still valid, the reviewed revision is still live and no restore
 * decision is recorded. A review task with an open follow-up that an active
 * Lead owns still handles its requests. An open follow-up with another owner
 * never runs: it goes to `stale`, and its restores run again. Only a system
 * follow-up counts: an agent can give any task type to an ordinary child.
 * The caller passes only assets that are not parked.
 */
async function resumableRestores(
  state: ReviewState,
  assets: ReplacedAsset[],
  leadId: string,
  stale: Map<string, AgentTask>,
): Promise<ResumableRestore[]> {
  const live = new Map(assets.map((asset) => [asset.reviewRevision, asset]));
  const followedTasks = new Map<string, boolean>();
  const found = new Map<string, ResumableRestore>();
  for (const [requestId, binding] of Object.entries(state.requests)) {
    const relevant = touches(binding, live);
    if (!relevant && binding.taskId !== state.taskId) continue;
    let followed = followedTasks.get(binding.taskId);
    if (followed === undefined) {
      followed = false;
      for (const child of await getChildTasks(binding.taskId)) {
        if (
          child.source !== "system" ||
          child.taskType !== FOLLOW_UP_TASK_TYPE ||
          isTerminalTaskStatus(child.status)
        )
          continue;
        if (await ownedByActiveLead(child)) followed = true;
        else stale.set(child.id, child);
      }
      followedTasks.set(binding.taskId, followed);
    }
    if (followed || !relevant || (await getApprovalRequestById(requestId))?.status !== "approved")
      continue;
    for (const question of binding.questions) {
      const asset = live.get(question.reviewRevision);
      if (
        !asset ||
        found.has(question.reviewRevision) ||
        asset.extensionId !== question.extensionId ||
        asset.kind !== question.kind ||
        asset.assetId !== question.assetId ||
        asset.version !== question.version
      )
        continue;
      if (await getStorage().repos.extensions.findAssetRestore(question.reviewRevision)) continue;
      const restore = { ...question, approvalRequestId: requestId };
      if (await authorizesRestore(restore, leadId)) found.set(question.reviewRevision, restore);
    }
  }
  return [...found.values()];
}

/** One line per restore. Only server IDs, never names or content. */
function renderResumableRestores(restores: ResumableRestore[]): string {
  if (restores.length === 0) return "none";
  return restores
    .map(
      (restore) =>
        `- approvalRequestId \`${restore.approvalRequestId}\`, reviewRevision \`${restore.reviewRevision}\`, extensionId \`${restore.extensionId}\`, kind \`${restore.kind}\`, assetId \`${restore.assetId}\``,
    )
    .join("\n");
}

/**
 * Settle the work items of an ended review task (see the module doc). Reads
 * only; the caller writes the returned state. `live` holds the revisions that
 * are still live replacements.
 */
async function settleEndedTask(
  state: ReviewState,
  work: ReviewWork,
  task: AgentTask,
  live: ReadonlySet<string>,
): Promise<{ state: ReviewState; parked: string[] }> {
  const { byRevision: held } = await boundRevisions(state, new Set(work.open));
  const open = work.open.filter((revision) => !held.has(revision));
  const resume: string[] = [];
  for (const revision of work.resume) {
    if (!(await getStorage().repos.extensions.findAssetRestore(revision))) resume.push(revision);
  }
  const progress = open.length + resume.length < work.open.length + work.resume.length;
  const misses = { ...state.misses };
  const parked: string[] = [];
  const count = (revision: string, parkNow: boolean) => {
    const before = misses[revision] ?? 0;
    if (progress || !live.has(revision) || before >= MAX_REVIEW_MISSES) return;
    misses[revision] = parkNow ? MAX_REVIEW_MISSES : before + 1;
    if (misses[revision] >= MAX_REVIEW_MISSES) parked.push(revision);
  };
  // Undecided revisions are never counted: they stay eligible until a request holds them.
  for (const revision of resume) count(revision, task.status === "completed");
  return { state: { ...state, work: null, misses }, parked };
}

async function ensureReviewOnce(trigger: ReplacedReviewTrigger): Promise<ReplacedReviewOutcome> {
  if (!(await reviewLead())) return "no-lead";
  // Catalog composition stays outside the write transaction.
  const listed = await listReplacedAssets();

  return getStorage().transaction(async () => {
    const lead = await reviewLead();
    if (!lead) return "no-lead";
    let state = await readReviewState();
    // Cancel work that lost its Lead even if no live replacement needs another review.
    const stale = new Map<string, AgentTask>();
    let ended: AgentTask | null = null;
    if (state.taskId) {
      const task = await getTaskById(state.taskId);
      if (task && !isTerminalTaskStatus(task.status)) {
        if (await ownedByActiveLead(task)) return "open-task";
        stale.set(task.id, task);
      } else if (task && (await ownedByActiveLead(task))) {
        ended = task;
      }
    }
    const assets = await stillLive(listed, new Map());
    const live = new Set(assets.map((asset) => asset.reviewRevision));

    // Count the end of the previous task once, before any new work is chosen.
    const settled = ended !== null && state.work !== null;
    if (ended && state.work) {
      const result = await settleEndedTask(state, state.work, ended, live);
      state = result.state;
      if (result.parked.length > 0) {
        const { id, status } = ended;
        getStorage().afterCommit(() => {
          console.warn(
            `[extensions] Replaced-asset review task ${id} ended (${status}). No automatic review work for: ${result.parked.join(", ")}. An approval stays valid for a manual restore.`,
          );
        });
      }
    }
    // A return without a new task still records the settlement.
    async function keepSettled(outcome: ReplacedReviewOutcome): Promise<ReplacedReviewOutcome> {
      if (settled) await writeReviewState(state);
      return outcome;
    }

    const eligible = assets.filter((asset) => !isParked(state, asset.reviewRevision));
    const { byRevision, pending } = await boundRevisions(state, live);
    const open = eligible.filter((asset) => !byRevision.has(asset.reviewRevision));
    const openCount = open.length;
    const resume = await resumableRestores(state, eligible, lead.id, stale);
    for (const task of stale.values()) {
      await cancelTask(task.id, STALE_OWNER_REASON, { statusKind: "system" });
    }
    if (openCount === 0 && resume.length === 0) return keepSettled("nothing");

    const template = await resolveTemplate(REPLACED_REVIEW_TEMPLATE, {
      open_count: String(openCount),
      open_revisions: open.map((asset) => asset.reviewRevision).join(", ") || "none",
      pending_requests: pending.length > 0 ? pending.join(", ") : "none",
      resume_count: String(resume.length),
      resume_restores: renderResumableRestores(resume),
    });
    if (template.skipped) return keepSettled("skipped");

    const task = await createTaskExtended(template.text, {
      agentId: lead.id,
      routingAffinity: { leadOnly: true, capabilities: [] },
      routingReason: "skill",
      routingSource: "engine_default",
      source: "system",
      taskType: REPLACED_REVIEW_TASK_TYPE,
      tags: ["extensions", "replaced-review", "auto-generated"],
      priority: 70,
    });
    await writeReviewState({
      ...state,
      taskId: task.id,
      leadId: lead.id,
      work: {
        open: open.map((asset) => asset.reviewRevision),
        resume: resume.map((restore) => restore.reviewRevision),
      },
    });
    getStorage().afterCommit(() => {
      console.log(
        `[extensions] Replaced-asset review task ${task.id} created for lead ${lead.id} (${trigger}, ${openCount} open, ${resume.length} to resume, ${stale.size} stale cancelled)`,
      );
    });
    return "created";
  });
}

/** Never throw: a trigger must not break boot or registration. The check logs its outcome. */
export function triggerReplacedAssetsReview(trigger: ReplacedReviewTrigger): void {
  ensureReplacedAssetsReview(trigger).catch(() => undefined);
}

/**
 * Check for replaced-asset review work after an agent registers, joins, or
 * reconnects. Worker registrations return at once without starting a check.
 */
export function triggerReplacedAssetsReviewForRegisteredAgent(agent: Pick<Agent, "isLead">): void {
  if (!agent.isLead) return;
  triggerReplacedAssetsReview("lead-registered");
}

let bootTimer: ReturnType<typeof setTimeout> | null = null;

/** Check once after boot, with the delay of the boot triage task. */
export function scheduleReplacedAssetsReviewAtBoot(delayMs = REPLACED_REVIEW_BOOT_DELAY_MS): void {
  if (bootTimer) return;
  bootTimer = setTimeout(() => {
    bootTimer = null;
    triggerReplacedAssetsReview("boot");
  }, delayMs);
  bootTimer.unref?.();
}

export function stopReplacedAssetsReviewTimer(): void {
  if (bootTimer) clearTimeout(bootTimer);
  bootTimer = null;
}

// ============================================================================
// Review request (request-human-input)
// ============================================================================

/**
 * Route every system review task through the review checks, including old tasks.
 * Only the task linked in the marker can create a request in the transaction.
 */
export async function findReviewSourceTask(
  sourceTaskId: string | undefined,
): Promise<string | null> {
  if (!sourceTaskId) return null;
  return isSystemReviewTask(await getTaskById(sourceTaskId)) ? sourceTaskId : null;
}

/** The review revision prefix (`rr1_`) and its later versions. */
const RESERVED_QUESTION_ID = /^rr\d+_/;

/**
 * A question ID with the review revision prefix, also when the rest of the ID
 * is malformed, in another letter case or hidden by spaces or format
 * characters. Only the current review task can ask about such an ID: in an
 * ordinary request it could look like a review decision.
 */
export function isReservedReviewQuestionId(id: string): boolean {
  const normalized = id
    .normalize("NFKC")
    .replace(/[\s\p{Cc}\p{Cf}]+/gu, "")
    .toLowerCase();
  return RESERVED_QUESTION_ID.test(normalized);
}

/** An existing Lead that is not a retired extension agent. */
async function isActiveLead(agentId: string): Promise<boolean> {
  const agent = await getAgentHeader(agentId);
  return !!agent?.isLead && !(await isRetiredExtensionAgent(agentId, agent));
}

function isSystemReviewTask(
  task: { taskType?: string | null; source?: string | null } | null,
): boolean {
  return !!task && task.taskType === REPLACED_REVIEW_TASK_TYPE && task.source === "system";
}

/** System task types that continue the work of their parent task. */
const CONTINUATION_TASK_TYPES: ReadonlySet<string> = new Set([FOLLOW_UP_TASK_TYPE, "resume"]);
const MAX_REVIEW_WORK_HOPS = 8;

type ReviewWorkCandidate = Pick<AgentTask, "source" | "taskType" | "parentTaskId">;

/**
 * True for system work of the replaced-asset review: a system review task, or
 * a system follow-up or resume whose chain of system parents reaches one. A
 * reboot retry copies the source and type of its parent, so it is included.
 * Generic recovery (resume follow-ups and reboot retries) must skip this work:
 * the review check starts it again at the next boot or Lead registration,
 * inside the retry bound. A forged task can only lose its own recovery.
 */
export async function isReplacedReviewWork(task: ReviewWorkCandidate): Promise<boolean> {
  let current: ReviewWorkCandidate | null = task;
  for (let hop = 0; current && hop <= MAX_REVIEW_WORK_HOPS; hop++) {
    if (current.source !== "system") return false;
    if (current.taskType === REPLACED_REVIEW_TASK_TYPE) return true;
    if (!CONTINUATION_TASK_TYPES.has(current.taskType ?? "") || !current.parentTaskId) return false;
    current = await getTaskById(current.parentTaskId);
  }
  return false;
}

export type ReviewQuestionInput = {
  id: string;
  type: string;
  required?: boolean;
  allowOther?: boolean;
  options?: { value: string }[];
};

export type ReviewRequestResult =
  | { ok: true; request: ApprovalRequest }
  | { ok: false; error: string };

class ReviewRequestRefusal extends Error {}

function isAdminOnly(approvers: ApproverConfig | undefined): boolean {
  if (!approvers) return true;
  return (
    approvers.policy === "any" &&
    (approvers.users ?? []).length === 0 &&
    (approvers.roles ?? []).length === 1 &&
    approvers.roles![0] === ADMIN_ROLE
  );
}

function isKeepRestoreQuestion(question: {
  type: string;
  allowOther?: boolean;
  options?: { value: string }[];
}): boolean {
  const values = (question.options ?? []).map((option) => option.value).sort();
  return (
    question.type === "single-select" &&
    question.allowOther !== true &&
    values.length === 2 &&
    values[0] === KEEP &&
    values[1] === RESTORE
  );
}

function shapeError(questions: ReviewQuestionInput[], approvers?: ApproverConfig) {
  if (!isAdminOnly(approvers)) {
    return `A review request goes to admins only. Omit approvers, or set exactly {"roles":["admin"],"policy":"any"}.`;
  }
  const seen = new Set<string>();
  for (const question of questions) {
    if (seen.has(question.id)) return `Question ID ${question.id} occurs more than one time.`;
    seen.add(question.id);
    if (!isKeepRestoreQuestion(question)) {
      return `Question ${question.id}: use type "single-select" with exactly the option values "keep" and "restore", and no allowOther.`;
    }
    if (question.required === false)
      return `Question ${question.id}: a review question is required.`;
  }
  return null;
}

/** One line of Markdown-safe text from a name that a user can edit. */
function plainText(text: string): string {
  return text
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
    .trim()
    .replace(/[\\`*_{}[\]()#+!|<>~&"]/g, "\\$&");
}

/**
 * Only the creator of a schedule or workflow copy can edit, enable or run it
 * (`assertForkCreator`). A Lead restore makes the Lead that creator, and a
 * reused earlier copy keeps its own. Script and skill copies have no such lock.
 * The dashboard shows Fork on an independent schedule or workflow to a person
 * with their own token, so the text names that action and no ID.
 */
function recoveryCopyEditText(kind: ReplacedAsset["kind"]): string | null {
  if (kind !== "workflow" && kind !== "schedule") return null;
  return [
    "The Lead creates the recovery copy, so only the Lead can edit, enable or run it.",
    "If the server reuses an unchanged earlier copy, that copy keeps its name and creator.",
    "To change a copy that you did not create, open it in the dashboard with your own token and select Fork. You are the creator of the fork, so you can edit, enable and run it.",
  ].join(" ");
}

/**
 * The question the admin sees. Only server facts, never caller text. With no
 * differing field, the copy can be unverified history (no seed record): never
 * claim that it holds user changes. The dashboard path uses names that the
 * question already shows, so it adds no identifier.
 */
function renderReviewQuestion(asset: ReplacedAsset) {
  const changed = asset.differingFields.length > 0;
  const extension = plainText(asset.extensionName);
  // The first name that a new copy tries. A taken name or a reused copy gives another name.
  const copyName = plainText(recoveryCopyName(asset.kind, asset.name, asset.reviewRevision, 1));
  return {
    id: asset.reviewRevision,
    type: "single-select" as const,
    label: `Keep or restore the ${asset.kind} "${plainText(asset.name)}" of extension ${extension} (version ${asset.version})? Review ID: ${asset.reviewRevision}`,
    description: [
      changed
        ? `A user copy replaces the ${asset.kind} of the built-in extension ${extension}. The extension does not update a replaced asset.`
        : `The swarm treats this ${asset.kind} as a user copy of the built-in extension ${extension}. The extension does not update a replaced asset.`,
      changed
        ? `Changed fields: ${asset.differingFields.map(plainText).join(", ")}.`
        : "Changed fields: none. Each compared field equals the current extension version.",
      `To review it, open Settings, then Extensions, and select Details on ${extension}. The section "Replaced by your copy" links to the ${asset.kind}.`,
      changed
        ? "Restore keeps the asset ID and operator settings. The swarm saves your changes in an independent recovery copy first."
        : "Restore changes no compared field. It keeps the asset ID and operator settings, and the extension manages the asset again. The swarm saves an independent recovery copy first.",
      asset.kind === "script"
        ? `The recovery script is usually named "${copyName}". You can call it by that name.`
        : `The recovery copy is usually named "${copyName}". It starts disabled. If the extension is disabled, the original stays paused until you enable the extension.`,
      recoveryCopyEditText(asset.kind),
      "Keep leaves your copy unchanged.",
    ]
      .filter((paragraph): paragraph is string => paragraph !== null)
      .join("\n\n"),
    required: true,
    options: [
      { value: KEEP, label: "Keep my copy", description: "Change nothing." },
      {
        value: RESTORE,
        label: "Restore the extension version",
        description: "Save a recovery copy, then restore the extension version.",
      },
    ],
  };
}

function notCurrentRevision(revision: string): string {
  return `Question ${revision} is not a current reviewRevision. Call extension-replaced-assets again and use the returned values.`;
}

/**
 * Create a review request and its binding in one transaction. The questions
 * come from the server's current replacements; the caller only selects them.
 */
export async function createReviewApprovalRequest(input: {
  agentId: string;
  reviewTaskId: string;
  questions: ReviewQuestionInput[];
  approvers?: ApproverConfig;
  timeoutSeconds?: number;
  createdBy?: string;
}): Promise<ReviewRequestResult> {
  const invalid = shapeError(input.questions, input.approvers);
  if (invalid) return { ok: false, error: invalid };

  const byRevision = new Map((await listReplacedAssets()).map((a) => [a.reviewRevision, a]));
  const selected: ReplacedAsset[] = [];
  for (const question of input.questions) {
    const asset = byRevision.get(question.id);
    if (!asset) return { ok: false, error: notCurrentRevision(question.id) };
    selected.push(asset);
  }

  const id = crypto.randomUUID();
  try {
    const request = await getStorage().transaction(async () => {
      const state = await readReviewState();
      const task = await getTaskById(input.reviewTaskId);
      if (
        state.taskId !== input.reviewTaskId ||
        !task ||
        !isSystemReviewTask(task) ||
        isTerminalTaskStatus(task.status)
      ) {
        throw new ReviewRequestRefusal(
          "This task is no longer the current review task. Complete it without a request.",
        );
      }
      if (task.agentId !== input.agentId || !(await isActiveLead(input.agentId))) {
        throw new ReviewRequestRefusal(
          "Only the active Lead of the review task can request a review decision.",
        );
      }
      const live = new Set(
        (await stillLive(selected, new Map())).map((asset) => asset.reviewRevision),
      );
      const changed = selected.find((asset) => !live.has(asset.reviewRevision));
      if (changed) throw new ReviewRequestRefusal(notCurrentRevision(changed.reviewRevision));
      const { byRevision: held } = await boundRevisions(state, live);
      for (const asset of selected) {
        const holder = held.get(asset.reviewRevision);
        if (holder) {
          throw new ReviewRequestRefusal(
            `Revision ${asset.reviewRevision} already has request ${holder.requestId} (${holder.status}). Remove that question. Never request a second decision for a revision.`,
          );
        }
      }
      const created = await createApprovalRequest({
        id,
        title: `Review replaced built-in extension assets (review task ${input.reviewTaskId})`,
        questions: selected.map(renderReviewQuestion),
        approvers: REVIEW_APPROVERS,
        sourceTaskId: input.reviewTaskId,
        timeoutSeconds: input.timeoutSeconds,
        createdBy: input.createdBy,
      });
      if (created.status !== "pending") {
        throw new ReviewRequestRefusal(`The review request was created as ${created.status}.`);
      }
      const questions: BoundQuestion[] = selected.map((asset) => ({
        reviewRevision: asset.reviewRevision,
        extensionId: asset.extensionId,
        kind: asset.kind,
        assetId: asset.assetId,
        version: asset.version,
      }));
      await writeReviewState({
        ...state,
        requests: {
          ...state.requests,
          [id]: {
            taskId: input.reviewTaskId,
            leadId: input.agentId,
            createdAt: created.createdAt,
            questions,
          },
        },
      });
      return created;
    });
    return { ok: true, request };
  } catch (err) {
    if (err instanceof ReviewRequestRefusal || err instanceof ReviewStateError) {
      return { ok: false, error: err.message };
    }
    throw err;
  }
}

// ============================================================================
// Restore authorization
// ============================================================================

function refuse(message: string, status: 400 | 403 | 404 | 409 | 422 = 403): never {
  throw new ReplacedAssetError(message, status);
}

/**
 * Check that an admin approved this exact restore for the Lead. Reads only,
 * so a transaction replay or a retry after completion gets the same result.
 * The caller rechecks the live asset and its active version.
 */
export async function assertApprovedRestore(
  input: {
    extensionId: string;
    kind: ReplacedAssetKind;
    assetId: string;
    reviewRevision: string;
    approvalRequestId: string;
  },
  leadId: string,
): Promise<{ approverId: string; version: number }> {
  for (const key of [
    "extensionId",
    "kind",
    "assetId",
    "reviewRevision",
    "approvalRequestId",
  ] as const) {
    if (typeof input[key] !== "string" || input[key].length === 0)
      refuse(`${key} is required.`, 400);
  }
  if (!leadId || !(await isActiveLead(leadId))) {
    refuse("Only an active Lead can restore with an approval request.");
  }

  // Absent and pending both refuse with 403: neither calls for a new review.
  const request = await getApprovalRequestById(input.approvalRequestId);
  if (!request) refuse("The approval request does not exist.");

  let state: ReviewState;
  try {
    state = await readReviewState();
  } catch {
    refuse("The review decisions cannot be read. Request a new review.");
  }
  const binding = state.requests[request.id];
  if (!binding) {
    refuse(
      "This approval request is not a replaced-asset review request. Only a request from the review task can authorize a restore.",
    );
  }

  if (request.status === "pending") {
    refuse("The admin has not answered this review request yet. Wait for the follow-up task.");
  }
  if (request.status !== "approved") {
    refuse(`The review request is ${request.status}. It does not authorize a restore.`);
  }

  const approvers = request.approvers as ApproverConfig | null;
  if (!approvers || !isAdminOnly(approvers)) {
    refuse("The review request does not have admin-only approvers.");
  }
  if (request.sourceTaskId !== binding.taskId || request.workflowRunId) {
    refuse("The approval request does not belong to its review task.");
  }
  if (!isSystemReviewTask(await getTaskById(binding.taskId))) {
    refuse("The approval request does not belong to a system review task.");
  }

  const bound = binding.questions.find((q) => q.reviewRevision === input.reviewRevision);
  if (!bound) {
    refuse("The decision does not cover this reviewRevision. Request a new review.");
  }
  if (
    bound.extensionId !== input.extensionId ||
    bound.kind !== input.kind ||
    bound.assetId !== input.assetId
  ) {
    refuse("The decision covers a different asset. Request a new review.");
  }
  const questions = (request.questions ?? []) as ReviewQuestionInput[];
  const question = questions.find((q) => q.id === input.reviewRevision);
  if (!question || !isKeepRestoreQuestion(question)) {
    refuse("The review request has no keep or restore question for this revision.");
  }

  const responses = (request.responses ?? {}) as Record<string, unknown>;
  if (responses[input.reviewRevision] !== RESTORE) {
    refuse("The admin did not choose restore for this asset.");
  }

  const approverId = request.resolvedBy;
  if (!approverId) refuse("The review request has no recorded responder.");
  const vote = (request.approvals ?? []).find(
    (v) =>
      v.responder === approverId &&
      v.approved === true &&
      (v.responses as Record<string, unknown> | undefined)?.[input.reviewRevision] === RESTORE,
  );
  if (!vote) refuse("No recorded admin answer matches this decision.");
  if (approverId !== "operator") {
    const user = await getUserById(approverId);
    if (!user || !isActiveUser(user)) refuse("The responder is no longer an active user.");
    const roles = await getStorage().repos.rbac.listUserRoles(user.id);
    if (!roles.some((role) => role.id === ADMIN_ROLE_ID)) {
      refuse("The responder is no longer an admin.");
    }
  }

  return { approverId, version: bound.version };
}
