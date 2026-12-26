/**
 * Built-in global scripts catalog — the one concrete {@link Seeder} wired into
 * the generic seeder framework (see `src/be/seed`).
 *
 * Each entry's runtime source is a real `.ts` file under `./catalog/`, imported
 * here as text so it ships embedded in the compiled binary. {@link scriptsSeeder}
 * mirrors the `/api/scripts/upsert` pipeline (import allowlist -> typecheck, done in CI ->
 * signature + argsSchema extraction -> upsert at `global` scope). The framework
 * harness makes re-seeding version-aware: a pristine script updates when its
 * catalog source changes, a user-modified one is preserved.
 *
 * To add a script: drop a `<name>.ts` file in `./catalog/`, text-import it below,
 * add a manifest entry to {@link SEED_SCRIPTS}, and run
 * `bun run build:seed-script-schemas`. The `description` + `intent`
 * power `script-search` ranking — write them with the keywords an agent would
 * actually search for.
 */

import { extractScriptSignature } from "../../scripts-runtime/extract-signature";
import { validateScriptImports } from "../../scripts-runtime/import-allowlist";
import type { ScriptRecord } from "../../types";
import { computeContentHash } from "../db";
import { getScript, getScriptVersion, upsertScriptByName } from "../scripts/db";
import { extractArgsJsonSchema } from "../scripts/extract-schema";
import type { Seeder, SeederRunOptions, SeedItem } from "../seed/types";
import appSyncRunSrc from "./catalog/app-sync-run.ts" with { type: "text" };
import bootTriageSrc from "./catalog/boot-triage.inline.ts" with { type: "text" };
// @ts-ignore Bun text imports synthesize a default string for this helper (bun check on TS 7.1 no longer errors here; tsc and TS 7.0 still do).
import catalogReportSrc from "./catalog/catalog-report.inline.ts" with { type: "text" };
import completeTaskSrc from "./catalog/complete-task.ts" with { type: "text" };
import compoundInsightsSrc from "./catalog/compound-insights.inline.ts" with { type: "text" };
import contextBudgetGateSrc from "./catalog/context-budget-gate.ts" with { type: "text" };
import dateResolveSrc from "./catalog/date-resolve.ts" with { type: "text" };
import delegateSrc from "./catalog/delegate.ts" with { type: "text" };
import designSystemSeedSrc from "./catalog/design-system-seed.ts" with { type: "text" };
import dreamingApplySrc from "./catalog/dreaming-apply.ts" with { type: "text" };
import dreamingGatherSrc from "./catalog/dreaming-gather.ts" with { type: "text" };
import dreamingHeartbeatSrc from "./catalog/dreaming-heartbeat.ts" with { type: "text" };
import dreamingLearnSrc from "./catalog/dreaming-learn.ts" with { type: "text" };
import dreamingLearningsSrc from "./catalog/dreaming-learnings.ts" with { type: "text" };
import dreamingMemtaxSrc from "./catalog/dreaming-memtax.ts" with { type: "text" };
import dreamingMemtaxCreateSrc from "./catalog/dreaming-memtax-create.ts" with { type: "text" };
import dreamingOwnersSrc from "./catalog/dreaming-owners.ts" with { type: "text" };
import dreamingReportsCheckSrc from "./catalog/dreaming-reports-check.ts" with { type: "text" };
import dreamingRollbackSrc from "./catalog/dreaming-rollback.ts" with { type: "text" };
import dreamingTrimSrc from "./catalog/dreaming-trim.ts" with { type: "text" };
import dreamingVerifySrc from "./catalog/dreaming-verify.ts" with { type: "text" };
import failureTaxonomySrc from "./catalog/failure-taxonomy.ts" with { type: "text" };
import fetchReadableSrc from "./catalog/fetch-readable.ts" with { type: "text" };
import getChildOutputsSrc from "./catalog/get-child-outputs.ts" with { type: "text" };
import ghPrSnapshotSrc from "./catalog/gh-pr-snapshot.ts" with { type: "text" };
import githubIssuesPullSrc from "./catalog/github-issues-pull.ts" with { type: "text" };
import goalActionsSrc from "./catalog/goal-actions.ts" with { type: "text" };
import goalOracleSrc from "./catalog/goal-oracle.ts" with { type: "text" };
import goalTickSrc from "./catalog/goal-tick.ts" with { type: "text" };
import groupCountSrc from "./catalog/group-count.ts" with { type: "text" };
import heartbeatJevGateSrc from "./catalog/heartbeat-jev-gate.ts" with { type: "text" };
import jsonQuerySrc from "./catalog/json-query.ts" with { type: "text" };
import linearIssueSrc from "./catalog/linear-issue.ts" with { type: "text" };
import memoryDedupCheckSrc from "./catalog/memory-dedup-check.ts" with { type: "text" };
import memoryEvalSrc from "./catalog/memory-eval.ts" with { type: "text" };
import opsCatalogAuditSrc from "./catalog/ops-catalog-audit.inline.ts" with { type: "text" };
import prReviewPrepSrc from "./catalog/pr-review-prep.ts" with { type: "text" };
import procmemMineSrc from "./catalog/procmem-mine.ts" with { type: "text" };
import reportProgressSrc from "./catalog/report-progress.ts" with { type: "text" };
import scheduleHealthSrc from "./catalog/schedule-health.ts" with { type: "text" };
import scriptLatencyHeadroomSrc from "./catalog/script-latency-headroom.ts" with { type: "text" };
import scriptStormScanSrc from "./catalog/script-storm-scan.ts" with { type: "text" };
import slackThreadFlattenSrc from "./catalog/slack-thread-flatten.ts" with { type: "text" };
import smartRecallSrc from "./catalog/smart-recall.ts" with { type: "text" };
import stalledApprovalsScanSrc from "./catalog/stalled-approvals-scan.ts" with { type: "text" };
import starHistoryRefreshSrc from "./catalog/star-history-refresh.ts" with { type: "text" };
// @ts-ignore Bun text imports synthesize a default string for this helper (bun check on TS 7.1 no longer errors here; tsc and TS 7.0 still do).
import starHistoryRendererSrc from "./catalog/star-history-renderer.ts" with { type: "text" };
import swarmOverviewSrc from "./catalog/swarm-overview.ts" with { type: "text" };
import swarmUpdateCheckSrc from "./catalog/swarm-update-check.ts" with { type: "text" };
import taskContextGatheringSrc from "./catalog/task-context-gathering.ts" with { type: "text" };
import taskFailureAuditSrc from "./catalog/task-failure-audit.ts" with { type: "text" };
import textDiffSrc from "./catalog/text-diff.ts" with { type: "text" };
import toolUsageSrc from "./catalog/tool-usage.ts" with { type: "text" };
import waitForTaskSrc from "./catalog/wait-for-task.ts" with { type: "text" };
import weeklyDreamingApplySrc from "./catalog/weekly-dreaming-apply.ts" with { type: "text" };
import weeklyDreamingAsksGatherSrc from "./catalog/weekly-dreaming-asks-gather.ts" with {
  type: "text",
};
import weeklyDreamingDmSrc from "./catalog/weekly-dreaming-dm.ts" with { type: "text" };
import weeklyDreamingFrictionSrc from "./catalog/weekly-dreaming-friction.ts" with { type: "text" };
import weeklyDreamingMemoryGatherSrc from "./catalog/weekly-dreaming-memory-gather.ts" with {
  type: "text",
};
import weeklyDreamingOpsHealthSrc from "./catalog/weekly-dreaming-ops-health.ts" with {
  type: "text",
};
// @ts-ignore Bun text imports synthesize a default string for this helper (bun check on TS 7.1 no longer errors here; tsc and TS 7.0 still do).
import weeklyDreamingPreludeSrc from "./catalog/weekly-dreaming-prelude.ts" with { type: "text" };
import weeklyDreamingReportSrc from "./catalog/weekly-dreaming-report.ts" with { type: "text" };
import weeklyDreamingRollbackSrc from "./catalog/weekly-dreaming-rollback.ts" with { type: "text" };
import weeklyDreamingSkillsInstallSrc from "./catalog/weekly-dreaming-skills-install.ts" with {
  type: "text",
};
import weeklyDreamingSkillsPrepSrc from "./catalog/weekly-dreaming-skills-prep.ts" with {
  type: "text",
};
import weeklyDreamingSpendSrc from "./catalog/weekly-dreaming-spend.ts" with { type: "text" };
import weeklyDreamingVerifySrc from "./catalog/weekly-dreaming-verify.ts" with { type: "text" };
import workflowSilentGateScanSrc from "./catalog/workflow-silent-gate-scan.ts" with {
  type: "text",
};
import workflowSuggestScanSrc from "./catalog/workflow-suggest-scan.ts" with { type: "text" };
import { ciCheckedScript } from "./ci-checked";

export type SeedScript = {
  name: string;
  description: string;
  intent: string;
  source: string;
  /** Exact source hashes of hand-promoted earlier copies this entry may replace. */
  adoptHashes?: readonly string[];
};

// Text imports resolve to a string at runtime; TypeScript types them as the
// module's default export, so the cast restores the real shape.
const asText = (s: unknown): string => s as string;

const CATALOG_REPORT_IMPORT_RE = /^import\s+\{[^}]*\}\s+from "\.\/catalog-report";\n\n?/m;

function bundleCatalogReport(source: string): string {
  const helper = asText(catalogReportSrc);
  if (!CATALOG_REPORT_IMPORT_RE.test(source)) return source;
  return `${helper}\n\n${source.replace(CATALOG_REPORT_IMPORT_RE, "")}`;
}

const WEEKLY_DREAMING_IMPORT_RE = /^import\s+\{[^}]*\}\s+from "\.\/weekly-dreaming-prelude";$/m;

function bundleWeeklyDreaming(source: unknown): string {
  return asText(source).replace(WEEKLY_DREAMING_IMPORT_RE, () => asText(weeklyDreamingPreludeSrc));
}

export const SEED_SCRIPTS: SeedScript[] = [
  {
    name: "star-history-refresh",
    description:
      "Refresh stable public light/dark SVG star-history pages from GitHub with ETags and a last-known KV series.",
    intent:
      "Run hourly under the same page-owning agent identity; dryRun validates rendering before SVG page support deploys.",
    source:
      asText(starHistoryRendererSrc) +
      "\n" +
      asText(starHistoryRefreshSrc).replace(
        'import { renderChart } from "./star-history-renderer";',
        "",
      ),
  },
  {
    name: "gh-pr-snapshot",
    description:
      "One-call GitHub pull request snapshot: title, state, draft, mergeable, head SHA, CI check tallies (passed/failed/pending), the base branch's required checks from rulesets with a ciGreen verdict, review tallies, and optional unresolved threads. Batch mode takes up to 10 PRs.",
    intent:
      "Triage a GitHub PR's status in a single call instead of running several gh pr view / gh pr checks / gh api invocations.",
    source: asText(ghPrSnapshotSrc),
  },
  {
    name: "pr-review-prep",
    description:
      "Everything a PR reviewer gathers before judging, in one call: metadata, base and head SHA, changed files with numstat, a bounded diff with a truncation flag, CI graded against required checks (gh-pr-snapshot), prior reviews and comments, open review threads, linked issues, and one pr-triage-leads call. Server-side: it cannot touch the worker filesystem, so worktree checkout, install and local tests stay manual.",
    intent:
      "Replace the dozens of gh pr view / gh pr diff / gh api calls a reviewer makes before reading the code. Run it first in every PR review.",
    source: asText(prReviewPrepSrc),
  },
  {
    name: "github-issues-pull",
    description:
      "Pull a GitHub repository's issues (pull requests filtered out) as app-sync records: number, title, state, body, author, labels, comments and timestamps, with a completeness flag for the pull window.",
    intent:
      "Back a Swarm App model with GitHub issues — the worked example of a sync source script returning {records, complete} with placeholder-based auth.",
    source: asText(githubIssuesPullSrc),
  },
  {
    name: "app-sync-run",
    description:
      "Run a Swarm App's sync passes — refreshes every source-backed model, or just one model/source, and returns the per-pass created/updated/refreshed tallies.",
    intent:
      "Keep an app's synced rows fresh on a schedule or on demand; the script a targetType:'script' schedule points at to sync an app.",
    source: asText(appSyncRunSrc),
  },
  {
    name: "heartbeat-jev-gate",
    description:
      "Heartbeat checklist gate backed by a SystemOne decision model (Jev on TypeSafe or OpenRouter, Clef on Cloudflare Workers AI): scores a compact swarm state and returns {quiet, reason, summary} for HEARTBEAT_CHECKLIST_GATE_SCRIPT.",
    intent:
      "Skip quiet Lead heartbeat checklist ticks with a cheap Jev or Clef decision; with no credential it asks a human once, then stays a no-op until a key is added.",
    source: asText(heartbeatJevGateSrc),
  },
  {
    name: "fetch-readable",
    description:
      "Fetch a web page and extract clean readable article text — strips scripts, styles, nav, headers, footers, ads and HTML tags, and decodes entities.",
    intent:
      "Read the actual content of a URL without wading through raw HTML; readable-article / reader-mode extraction.",
    source: asText(fetchReadableSrc),
  },
  {
    name: "design-system-seed",
    description:
      "Build the org design system from a site URL, a pasted CSS variable block or a preset, publish a preview page in the swarm look, and save it with save: true once the requester approves.",
    intent:
      "Seed or rebrand the org design system / page theme / brand colors and fonts from a website or shadcn CSS, with a preview before saving.",
    source: asText(designSystemSeedSrc),
  },
  {
    name: "json-query",
    description:
      "Run a jq-style path/filter query over any JSON value: dot fields, [n] indexing, [] iteration, | pipes, and keys/values/length/type functions.",
    intent: "Extract a value from a JSON blob without shelling out to a curl | jq pipeline.",
    source: asText(jsonQuerySrc),
  },
  {
    name: "group-count",
    description:
      "Group an array of objects by a field (dotted paths supported), returning per-group counts sorted by frequency plus an optional numeric sum.",
    intent:
      "Aggregate or tally records — counts and sums by category — without writing ad-hoc reduce code.",
    source: asText(groupCountSrc),
  },
  {
    name: "date-resolve",
    description:
      "Resolve a natural-language date expression (yesterday, last week, Thursday, 7d ago, an ISO date) into an ISO timestamp or a {start,end} range.",
    intent:
      "Turn fuzzy human date phrases into concrete timestamps for filtering, querying or scheduling.",
    source: asText(dateResolveSrc),
  },
  {
    name: "text-diff",
    description:
      "Compare two strings line-by-line with an LCS diff and return a unified-diff summary plus added/removed/unchanged counts.",
    intent: "See exactly what changed between two versions of a text, config or document.",
    source: asText(textDiffSrc),
  },
  {
    name: "task-failure-audit",
    description:
      "Scan recently failed swarm tasks and cluster them by failure reason, agent or schedule to surface recurring problems.",
    intent:
      "Find patterns in swarm task failures — which agent, schedule or error keeps breaking — for a reliability review.",
    source: bundleCatalogReport(asText(taskFailureAuditSrc)),
  },
  {
    name: "memory-dedup-check",
    description:
      "Semantic-search existing swarm memories for near-duplicates of a candidate text and report matches above a similarity threshold.",
    intent:
      "Avoid writing a redundant memory — check whether something equivalent is already stored before saving.",
    source: asText(memoryDedupCheckSrc),
  },
  {
    name: "linear-issue",
    description:
      "Fetch a Linear issue by its identifier (e.g. DES-123): title, status, priority, assignee and comments.",
    intent:
      "Pull Linear ticket context into a task without leaving the swarm or opening a browser.",
    source: asText(linearIssueSrc),
  },
  {
    name: "slack-thread-flatten",
    description:
      "Fetch a Slack thread by channel + thread timestamp and flatten it into a readable chronological transcript.",
    intent: "Turn a Slack thread into plain text for summarizing or as task context.",
    source: asText(slackThreadFlattenSrc),
  },
  {
    name: "smart-recall",
    description:
      "Multi-query fan-out memory search with dedup and composite reranking (bestSimilarity + 0.05 * hitCount). Returns unique memories across all queries.",
    intent:
      "Recall relevant memories using multiple search angles — better coverage than a single query. Use for task onboarding, context gathering, or before writing new memories.",
    source: asText(smartRecallSrc),
  },
  {
    name: "task-context-gathering",
    description:
      "Get task details and recall relevant memories in one call — returns a slimmed task projection plus deduped and reranked memories from multi-query fan-out.",
    intent:
      "Task onboarding: one call instead of task_get plus multiple memory_search calls. Pass the task description split into 2-4 natural-language queries.",
    source: asText(taskContextGatheringSrc),
  },
  {
    name: "swarm-update-check",
    description:
      "Compare the running agent-swarm version (API /health) with the latest GitHub release of desplega-ai/agent-swarm as numeric major.minor.patch, and hand the lead one notify task only when a newer release exists.",
    intent:
      "Daily zero-config upgrade watchdog behind the daily-swarm-update-check schedule; dryRun reports the verdict without notifying.",
    source: asText(swarmUpdateCheckSrc),
  },
  {
    name: "schedule-health",
    description:
      "Per-schedule failure rate check over recent tasks — flags schedules with failure rates above a configurable threshold.",
    intent:
      "Find unhealthy schedules that keep failing — for daily compounding, reliability reviews, or ops triage.",
    source: bundleCatalogReport(asText(scheduleHealthSrc)),
  },
  {
    name: "tool-usage",
    description:
      "Tool usage histogram from session_logs — top tools by call count over a time window, optionally filtered by agent.",
    intent:
      "See which MCP tools agents use most — for SDK gap analysis, optimization, or daily ops snapshots.",
    source: asText(toolUsageSrc),
  },
  {
    name: "compound-insights",
    description:
      "All-in-one swarm-wide daily ops snapshot: task completion/failure summary, real failure clusters (excludes superseded/cancelled bookkeeping), schedule health flags, tool usage top-25, memory health/pollution stats, seed-script candidate tool triplets, and a per-agent breakdown. Aggregates across ALL agents via direct read-only SQL.",
    intent:
      "Single-call daily compounding Phase 0 helper — replaces ~25 raw tool roundtrips with one compressed JSON result covering every agent. For daily evolution, self-scripting candidates, ops reviews, or heartbeat context.",
    source: bundleCatalogReport(asText(compoundInsightsSrc)),
  },
  {
    name: "memory-eval",
    description:
      "3-axis memory quality evaluation: carry-forward context (do follow-up tasks retrieve useful memories from prior tasks?), follow preferences (are CLAUDE.md/IDENTITY.md/SOUL.md/TOOLS.md memories retrieved and useful?), and stay current (what fraction of retrieved memories are fresh vs stale?). Outputs a baseline report to a swarm Page and the return value.",
    intent:
      "Measure memory system health across OpenAI Dreaming-inspired axes — before/after baseline for architecture changes, blog-post numbers, daily quality monitoring.",
    source: asText(memoryEvalSrc),
  },
  {
    name: "ops-catalog-audit",
    description:
      "Audit-as-code catalog check for schedules, workflows, and prompt/template drift. Clusters actionable findings by goal and can publish an authed HTML report page.",
    intent:
      "Re-run the ops inventory audit in one call: duplicate/dead schedules, code-work routing risks, enabled workflow fixtures, structured-output gate gaps, prompt registry drift, stale hosts, and systemDefault skill duplicates.",
    source: bundleCatalogReport(asText(opsCatalogAuditSrc)),
  },
  {
    name: "boot-triage",
    description:
      "Post-restart heartbeat triage snapshot: deploy restart PR context, recent real failures, stuck offline-agent work, orphaned tasks, and superseded tasks missing resume children.",
    intent:
      "Run immediately after a swarm restart to gather deterministic boot triage data in one read-only call before the Lead decides what to retry, cancel, or escalate.",
    source: asText(bootTriageSrc),
  },
  {
    name: "delegate",
    description:
      "Delegate a task to a swarm agent BY NAME — resolves the agent name to its id, sends the subtask (optionally linked via parentTaskId), and returns the created taskId.",
    intent:
      "Send / assign / hand off a subtask to another agent by name without knowing its UUID — one call instead of get-swarm + send-task.",
    source: asText(delegateSrc),
  },
  {
    name: "wait-for-task",
    description:
      "Bounded wait (max ~25s per call) for a task to reach a terminal state (completed/failed/cancelled). Returns {done, status, output}. While done=false, do not chain calls: use the await-tasks tool, or defer with wakeOn settled.",
    intent:
      "Wait for / poll a subtask or delegated child task to finish and get its output, without hand-rolling sleep + get-task-details loops.",
    source: asText(waitForTaskSrc),
  },
  {
    name: "get-child-outputs",
    description:
      "Collect all child tasks of a parent task with their status and output in one call. Returns {children:[{id,status,agentId,output}], allDone} for fan-out aggregation.",
    intent:
      "Gather results of delegated subtasks / children of a parent task to aggregate fan-out work without per-child get-task-details calls.",
    source: asText(getChildOutputsSrc),
  },
  {
    name: "complete-task",
    description:
      "Mark a task completed (or failed) with its final output via task_storeProgress — the one-call way to finish an assigned task from a script.",
    intent:
      "Complete / finish / close out my task with final output from inside a script (code-mode) instead of the store-progress tool.",
    source: asText(completeTaskSrc),
  },
  {
    name: "report-progress",
    description:
      "Post an in-progress note on a task via task_storeProgress without changing its terminal state.",
    intent: "Report / store a progress update note on my current task from inside a script.",
    source: asText(reportProgressSrc),
  },
  {
    name: "swarm-overview",
    description:
      "One-call swarm snapshot: every registered agent's name/role/status plus task counts grouped by status.",
    intent:
      "See who is in the swarm and what tasks are running — swarm stats / agent list / task counts in a single call.",
    source: asText(swarmOverviewSrc),
  },
  {
    name: "dreaming-apply",
    description:
      "Dreaming lane A apply: identity and memory ops from the approved synthesis, capped, guarded, logged to KV with pre-images. Run by the lead with fromRun; loadResult returns the stored result.",
    intent:
      "Apply the approved identity and memory changes with Lead authority, or replay their stored result.",
    source: asText(dreamingApplySrc),
  },
  {
    name: "dreaming-gather",
    description:
      "Dreaming step 1: read-only gather of the last day of tasks, agent profiles, skills, memory, workflow changes and budget. Resolves the run's lead, coder and writer agent ids.",
    intent: "Collect the nightly dreaming inputs and resolve who runs the Lead-authority steps.",
    source: asText(dreamingGatherSrc),
  },
  {
    name: "dreaming-heartbeat",
    description:
      "Dreaming lane C: the lead's HEARTBEAT triage and prune (plan, stage, check, apply, revert, selftest).",
    intent: "Keep the lead's heartbeat file short, with drafts checked before a guarded write.",
    source: asText(dreamingHeartbeatSrc),
  },
  {
    name: "dreaming-learn",
    description:
      "Dreaming learning loop: scores past cuts and pins and records per-lane night-over-night metrics in KV.",
    intent: "Score the effect of earlier dreaming changes so the next night can learn from them.",
    source: asText(dreamingLearnSrc),
  },
  {
    name: "dreaming-learnings",
    description:
      "Dreaming learnings triage: plan (cursor-ordered and reused learnings in bounded batches), report (promote, keep or drop per learning, as rows for lane B) and controls. No writes.",
    intent:
      "Decide each learning's fate before its TTL: promote it into /longterm, keep it, or drop it.",
    source: asText(dreamingLearningsSrc),
  },
  {
    name: "dreaming-memtax",
    description:
      "Dreaming lane B1: memory taxonomy plan, classify-batch report and controls. Classify only; no memory writes.",
    intent: "Classify swarm memory into the long-term taxonomy without writing.",
    source: asText(dreamingMemtaxSrc),
  },
  {
    name: "dreaming-memtax-create",
    description:
      "Dreaming lane B: compose, validate and write long-term memory docs (create, edit, tidy), capped, with pre-images and rollback; controls mode for self-tests.",
    intent: "Distill memory into long-term docs behind write guards, or roll them back.",
    source: asText(dreamingMemtaxCreateSrc),
  },
  {
    name: "dreaming-owners",
    description:
      "Dreaming owners: sends follow-up tasks for proposals that need an owner (script builds, reviews), with a routing reason.",
    intent: "Hand off dreaming proposals that need a person or a coding agent.",
    source: asText(dreamingOwnersSrc),
  },
  {
    name: "dreaming-reports-check",
    description:
      "Dreaming: check per-agent self-reports against the roster, list the ones to retry, and merge first and retry results.",
    intent: "Validate and merge the nightly agent self-reports before synthesis.",
    source: asText(dreamingReportsCheckSrc),
  },
  {
    name: "dreaming-rollback",
    description:
      "Dreaming manual rollback: reads the run ledger in KV and undoes applied items in reverse, re-reading after each restore. Supports dryRun.",
    intent: "Undo one dreaming run's changes by hand.",
    source: asText(dreamingRollbackSrc),
  },
  {
    name: "dreaming-trim",
    description:
      "Dreaming profile trims: plan (pick oversized fields), apply (net-smaller check, write, re-read, survival, cut ledger), revert, selftest.",
    intent: "Plan and apply profile-field trims with pre-images in KV and a survival check.",
    source: asText(dreamingTrimSrc),
  },
  {
    name: "dreaming-verify",
    description:
      "Dreaming verify: checks synthesis claims against real writes, flags unclaimed writes and silent refusals, checks survival of earlier changes, writes the run ledger.",
    intent: "Verify that what dreaming said it changed is what actually changed.",
    source: asText(dreamingVerifySrc),
  },
  {
    name: "goal-tick",
    description:
      "Goals lane tick: checks every due goal in the Goals app, settles finished work, dispatches the next iteration, and asks a person through one-click requests (goal-ask) or a bot DM when a goal stops. Args: lane (appId, Slack DM user, answering person, agent-fs), dryRun, goalId.",
    intent:
      "Drive goals toward their objectives on a schedule: the goal-driver workflow runs it every 10 minutes.",
    source: asText(goalTickSrc),
  },
  {
    name: "goal-actions",
    description:
      "Goals lane actions: create, update, pause, resume, cancel, answer, sign and rebase-oracle on one goal of the Goals app (lane.appId).",
    intent: "Apply a person's or the tick's decision to a goal.",
    source: asText(goalActionsSrc),
  },
  {
    name: "goal-oracle",
    description:
      "Goals lane oracle: validate, pin, evaluate and verifySignature for a goal's fixed acceptance list (inline, or a file on agent-fs).",
    intent: "Decide whether a goal is met item by item against a pinned acceptance list.",
    source: asText(goalOracleSrc),
  },
  {
    name: "weekly-dreaming-apply",
    description:
      "Weekly dreaming: backs up, then writes the high and medium risk memory findings the judge marked safe. At most 40 edits per run, guarded per row, with a KV ledger and a dry run.",
    intent: "Apply the weekly memory findings with a backup of every row before its write.",
    source: bundleWeeklyDreaming(weeklyDreamingApplySrc),
  },
  {
    name: "weekly-dreaming-asks-gather",
    description:
      "Weekly dreaming: collects the asks people sent to the swarm in the window, the ask clusters of earlier runs and the live automation, for the asks judge. Read-only on swarm data.",
    intent:
      "Collect repeated asks from people so a judge can find work worth a skill, script or workflow.",
    source: bundleWeeklyDreaming(weeklyDreamingAsksGatherSrc),
  },
  {
    name: "weekly-dreaming-dm",
    description:
      "Weekly dreaming: sends the report summary and the decisions as one Slack message to the target set on the workflow. A dry run sends nothing.",
    intent: "Post the weekly dreaming summary to the configured person or channel.",
    source: bundleWeeklyDreaming(weeklyDreamingDmSrc),
  },
  {
    name: "weekly-dreaming-friction",
    description:
      "Weekly dreaming step 1: checks the workflow settings, fixes the run window, and measures how often the tracked person had to correct an agent, by cause, against a baseline.",
    intent: "Validate the weekly dreaming settings and measure user friction and corrections.",
    source: bundleWeeklyDreaming(weeklyDreamingFrictionSrc),
  },
  {
    name: "weekly-dreaming-memory-gather",
    description:
      "Weekly dreaming: picks the swarm memories to audit (changed this week, a rotating slice of the rest, open findings carried over) with checks a judge can use. Read-only on swarm data.",
    intent: "Collect memory audit candidates for stale, contradictory or duplicate facts.",
    source: bundleWeeklyDreaming(weeklyDreamingMemoryGatherSrc),
  },
  {
    name: "weekly-dreaming-ops-health",
    description:
      "Weekly dreaming: health of tasks, workflows, schedules, scripts and skills in the window: repeated failures, erroring schedules, idle skills. Read-only on swarm data.",
    intent: "Weekly automation and failure health report.",
    source: bundleWeeklyDreaming(weeklyDreamingOpsHealthSrc),
  },
  {
    name: "weekly-dreaming-report",
    description:
      "Weekly dreaming: merges all lanes into one Markdown report and a JSON record with a summary, decisions, a run-over-run scorecard, applied changes and lane status.",
    intent: "Build the weekly dreaming report from the lane results.",
    source: bundleWeeklyDreaming(weeklyDreamingReportSrc),
  },
  {
    name: "weekly-dreaming-rollback",
    description:
      "Weekly dreaming manual rollback: restores the memories one run changed or deleted from its KV backup. Shows the plan by default; execute: true writes.",
    intent: "Undo the memory changes of one weekly dreaming run by hand.",
    source: bundleWeeklyDreaming(weeklyDreamingRollbackSrc),
  },
  {
    name: "weekly-dreaming-skills-install",
    description:
      "Weekly dreaming: installs the skill drafts a person ticked in the approval, and records the outcome. Without an approved response it installs nothing.",
    intent: "Install approved skill drafts from the weekly dreaming run.",
    source: bundleWeeklyDreaming(weeklyDreamingSkillsInstallSrc),
  },
  {
    name: "weekly-dreaming-skills-prep",
    description:
      "Weekly dreaming: checks this run's skill drafts and prepares the approval questions. Skips with a reason when no approver is set or no draft is left.",
    intent: "Prepare the skill draft approval for the weekly dreaming run.",
    source: bundleWeeklyDreaming(weeklyDreamingSkillsPrepSrc),
  },
  {
    name: "weekly-dreaming-spend",
    description:
      "Weekly dreaming: model spend in the window against the week before, by origin, agent and task, with failed-task spend and the cache read share. Read-only on swarm data.",
    intent: "Weekly spend and cost report by schedule, workflow, agent and task.",
    source: bundleWeeklyDreaming(weeklyDreamingSpendSrc),
  },
  {
    name: "weekly-dreaming-verify",
    description:
      "Weekly dreaming: re-reads every memory the apply step says it wrote and compares it with the ledger, then reports verified, partial, mismatch or skipped.",
    intent: "Verify that the weekly memory writes landed as claimed.",
    source: bundleWeeklyDreaming(weeklyDreamingVerifySrc),
  },
  {
    name: "procmem-mine",
    description:
      "Dreaming procedure miner: clusters the tool-call sequences of completed agent tasks over the last days and ranks repeats by tool calls, with scripted share and sample task ids. Read-only, Postgres only.",
    intent:
      "Find measured, repeated procedures that a script or a skill-wired script could replace, as evidence for the scriptify lane.",
    source: asText(procmemMineSrc),
    // The prototype promoted by hand before this seed existed: it throws on a failed read
    // and returns `top` without `ok`, so the dreaming synthesis read it as "no measurement".
    adoptHashes: ["804886dd92fd88b60ef9f9e82e1fc3ebabb366dbd239146d69f78511787e6437"],
  },
  {
    name: "workflow-suggest-scan",
    description:
      "Lead, on a person's ask: their similar earlier asks (word Jaccard, one per day), the workflow-suggest ledger, install workflows ranked by fit with run health, maturity and connected integrations. Read-only.",
    intent:
      "Decide whether to offer a workflow inside the reply to a person who keeps asking for the same kind of work.",
    source: asText(workflowSuggestScanSrc),
  },
  // The dreaming audits: the dreaming workflow runs each one before gather, which reads their output.
  {
    name: "failure-taxonomy",
    description:
      "Classify every failed task in a window into benign classes (infra, engine dedup, cascade, output contract, QA probes, plus classes configured in KV) and needsTriage classes, per agent, with a share-normalised trend against the prior window and read-evidence controls.",
    intent:
      "Tell real failures from correct stops and transient infra before triaging failed tasks; teach it your agents' stop phrasing through the failure-taxonomy KV classes.",
    source: asText(failureTaxonomySrc),
  },
  {
    name: "script-latency-headroom",
    description:
      "Script wall-clock headroom: per-script peak and mean duration against the script-run ceiling, split at each script's last source change, with regressed-after-change, recovered, fleet-load and mix-shift verdicts.",
    intent:
      "Find scripts drifting toward their timeout, or made slower by their own last edit, before they start failing.",
    source: asText(scriptLatencyHeadroomSrc),
  },
  {
    name: "script-storm-scan",
    description:
      "Find script failure storms: a caller looping a failing script (per-minute bursts), with the top error, the calling agents and each script's success rate.",
    intent:
      "Catch callers stuck retrying a failing script, which task-level audits miss because the calling task completes.",
    source: asText(scriptStormScanSrc),
  },
  {
    name: "stalled-approvals-scan",
    description:
      "List workflow runs parked on a human approval past a threshold, and running runs gone idle, with a dated ack registry in KV for lanes whose wait is known.",
    intent:
      "Surface workflow runs silently waiting on a person or stuck mid-run, which no failure audit sees.",
    source: asText(stalledApprovalsScanSrc),
  },
  {
    name: "workflow-silent-gate-scan",
    description:
      "Find workflow gate nodes whose negative port has ended every run for days: the lane behind them produces nothing while every run reads completed. Dated acks in KV, hour-bucket cache for high-volume workflows.",
    intent: "Detect a dead workflow lane hidden behind a gate that rejects every run.",
    source: asText(workflowSilentGateScanSrc),
  },
  {
    name: "context-budget-gate",
    description:
      "Measure each agent's identity files (CLAUDE.md, SOUL.md, IDENTITY.md, TOOLS.md, HEARTBEAT.md) against per-session budgets, flag CLAUDE.md tail-cut risk and growth since a stored baseline.",
    intent: "Keep agent profiles inside the prompt budget so their rules reach every session.",
    source: asText(contextBudgetGateSrc),
  },
];

/**
 * Explicit list of every seeded script whose source reads `agent_memory`.
 * Granting `memory-store` or `memory-edit` to an extension is blocked while any
 * listed script differs from this image's seeded version, because an edited or
 * un-updated copy may lack the `extension:` owner exclusion filter.
 */
export const SEEDED_MEMORY_READER_SCRIPTS = [
  "compound-insights",
  "dreaming-apply",
  "dreaming-gather",
  "dreaming-heartbeat",
  "dreaming-learn",
  "dreaming-learnings",
  "dreaming-memtax",
  "dreaming-memtax-create",
  "dreaming-rollback",
  "dreaming-trim",
  "dreaming-verify",
  "memory-eval",
  "weekly-dreaming-apply",
  "weekly-dreaming-memory-gather",
  "weekly-dreaming-ops-health",
  "weekly-dreaming-rollback",
  "weekly-dreaming-verify",
] as const;

const SEED_SCRIPT_CONTENT_HASHES = new Map<string, string>(
  SEED_SCRIPTS.map((script) => [script.name, computeContentHash(script.source)]),
);

/**
 * Return the sorted names of seeded `agent_memory` reader scripts whose live
 * global copy differs from this image's seeded version.
 *
 * Mirrors the pristine check in `runSeeder` (`src/be/seed/runner.ts`):
 * - absent upstream -> not installed, cannot run -> not flagged
 * - live copy byte-identical to this image's catalog source -> in sync
 *   (including after a manual restore before reboot) -> not flagged
 * - any other live copy -> either user-modified (preserved by the seeder
 *   because its live hash differs from `seed_state.seededHash` or has no
 *   `seed_state`) or an un-updated older seed (for example when seeding is
 *   disabled); fail closed on both.
 */
export async function modifiedSeededMemoryReaderScripts(): Promise<string[]> {
  const modified: string[] = [];
  for (const name of SEEDED_MEMORY_READER_SCRIPTS) {
    const existing = await getScript({ name, scope: "global" });
    if (!existing) continue;
    const expectedHash = SEED_SCRIPT_CONTENT_HASHES.get(name);
    if (
      !expectedHash ||
      existing.contentHash !== expectedHash ||
      computeContentHash(existing.source) !== expectedHash
    ) {
      modified.push(name);
    }
  }
  return modified.sort();
}

/** Marks each `script_versions` row that the seeder wrote. */
const SEED_CHANGE_REASON = "Seeded from the built-in scripts catalog (src/be/seed-scripts)";

/**
 * The seed hash of a script covers its source only. This checks the rest of what
 * `scriptsSeeder.apply` writes. The description and intent may be those of `seed`, or those of
 * the version the seeder wrote with the live source: an edit of only these two adds no version,
 * and the seeder keeps the old ones when only they change in the catalog.
 */
export async function scriptMetadataAsSeeded(
  script: ScriptRecord,
  seed: SeedScript,
): Promise<boolean> {
  if (script.fsMode !== "none" || script.isScratch || script.executor !== null) return false;
  if (computeContentHash(script.source) !== script.contentHash) return false;
  const written = await getScriptVersion({ scriptId: script.id, contentHash: script.contentHash });
  const known = written?.changeReason === SEED_CHANGE_REASON ? [seed, written] : [seed];
  return known.some(
    ({ description, intent }) => script.description === description && script.intent === intent,
  );
}

/** A catalog entry resolved into a generic {@link SeedItem}. */
type ScriptSeedItem = SeedItem & { script: SeedScript };

/**
 * The one concrete {@link Seeder} wired up today: lands the built-in scripts
 * catalog at `global` scope.
 *
 * `key` is the script name. `contentHash` is the same SHA-256 of the source
 * that the `scripts` table stores in its `contentHash` column, so a pristine
 * upstream row hashes identically to its catalog source — letting the harness
 * detect "pristine vs user-modified" without any script-specific logic.
 */
export const scriptsSeeder: Seeder<ScriptSeedItem> = {
  kind: "script",

  items(): ScriptSeedItem[] {
    return SEED_SCRIPTS.map((script) => ({
      key: script.name,
      contentHash: computeContentHash(script.source),
      adoptHashes: script.adoptHashes,
      script,
    }));
  },

  async upstreamHash(item): Promise<string | null> {
    const existing = await getScript({ name: item.key, scope: "global" });
    return existing ? existing.contentHash : null;
  },

  async apply(item, _action, opts?: SeederRunOptions): Promise<void> {
    const { script } = item;

    // No typecheck: this image's sources against this image's types cannot fail here and pass
    // in CI, where seed-scripts.test.ts checks every catalog script. It took 7 s per first boot.
    const checked = ciCheckedScript(script.name, script.source);
    if (!checked) {
      const imports = validateScriptImports(script.source);
      if (!imports.ok) throw new Error(`import check: ${imports.diagnostic}`);
    }

    // upsertScriptByName handles both create and update (and bumps the
    // script_versions history), so a single path serves either action.
    // Seed writes carry no agent and no person on purpose: the audit columns
    // stay NULL so a seeded row is never attributed to whoever booted the API.
    await upsertScriptByName({
      name: script.name,
      scope: "global",
      scopeId: null,
      source: script.source,
      description: script.description,
      intent: script.intent,
      signatureJson: JSON.stringify(extractScriptSignature(script.source)),
      argsJsonSchema: checked ? checked.argsJsonSchema : await extractArgsJsonSchema(script.source),
      fsMode: "none",
      agentId: null,
      isScratch: false,
      typeChecked: true,
      changeReason: SEED_CHANGE_REASON,
      embeddingMode: opts?.scriptEmbeddingMode ?? "sync",
    });
  },
};
