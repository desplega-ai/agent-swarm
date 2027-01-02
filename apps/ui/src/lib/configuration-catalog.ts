// Configuration catalog — single source of truth for the /settings/configuration
// page.
//
// Each entry maps to a **non-secret** `swarm_config` row in the `global` scope
// (the same store the Integrations UI writes to). Stored values override deployment
// env at boot and after the server's debounced auto-reload. Entries flagged `restartRequired` are read
// once at process start and need a full server restart.
//
// Reserved keys (`API_KEY`, `SECRETS_ENCRYPTION_KEY`) and anything
// credential-shaped are intentionally NOT listed here — secrets belong on the
// Integrations / Secrets pages, and the server rejects reserved keys outright
// (see `src/be/swarm-config-guard.ts`).

import type { ModelTierPreview } from "@/api/types";
import type { DurationUnit } from "./configuration-values";

const DOCS = "https://docs.agent-swarm.dev/docs/";

export type ConfigCatalogKind =
  | "boolean"
  | "enum"
  | "number"
  | "string"
  | "multiselect"
  | "json"
  | "color";

export interface ConfigCatalogEntry {
  /** swarm_config key — also the env var name (e.g. "STEERING_ENABLED"). */
  key: string;
  label: string;
  /** Stays on the page. Anything about data loss, cost, security or permissions goes here. */
  description: string;
  /** Secondary detail, shown in the tooltip next to the label. */
  help?: string;
  kind: ConfigCatalogKind;
  /** An empty saved string disables this Slack icon or Telegram reaction. */
  emptyDisablesIcon?: boolean;
  /** Native storage unit for numeric durations. Never inferred by the renderer. */
  unit?: DurationUnit;
  /** Allowed values for enum and comma-separated multiselect controls. */
  options?: string[];
  /**
   * Effective value when neither an env var nor a DB row is present. Rendered
   * as a "Default: X" hint; for boolean/enum it also seeds the control.
   */
  defaultValue?: string;
  docsUrl?: string;
  /** Read once at boot — saving is not enough, the server must restart. */
  restartRequired?: boolean;
  /** The server reads the stored value directly on use. */
  appliesOnSave?: boolean;
  placeholder?: string;
  /** `"image"`: the value is an image URL, previewed live next to the field. */
  preview?: "image";
  /**
   * Model tier rows only: what the value resolves to on the server right now
   * (from `GET /api/models-catalog/tiers`), shown under the description.
   */
  resolvesTo?: {
    model: string | null;
    alias: string | null;
    source: "tier-config" | "tier-default";
    /** A configured value resolved to nothing, so the built-in default applies. */
    fellBack?: boolean;
  };
}

export interface ConfigCatalogGroup {
  id: string;
  title: string;
  description: string;
  entries: ConfigCatalogEntry[];
}

/**
 * The Model tiers group is not in `CONFIGURATION_GROUPS`: its rows (one per
 * provider and tier), their defaults and what they resolve to come from
 * `GET /api/models-catalog/tiers`, so the dashboard has no copy of the
 * server's tier defaults. Merged into the page by `withModelTierGroup`.
 */
export function modelTierConfigGroup(tiers: ModelTierPreview[]): ConfigCatalogGroup | null {
  if (tiers.length === 0) return null;
  return {
    id: "model-tiers",
    title: "Model tiers",
    description:
      "Which model a modelTier task runs on each harness provider. Values are a model id, a CLI alias, or a latest: alias; the resolved model below is what the API picks from the live catalog today. A task's explicit model and a worker's own MODEL_TIER_* env still win.",
    entries: tiers.map((row) => ({
      key: row.key,
      label: `${row.provider} ${row.tier} tier model`,
      description: `The model a ${row.provider} worker runs for modelTier=${row.tier} tasks.`,
      help: "A model id, a CLI alias, or latest:<anthropic|openai|openrouter>/<target>[@stable|@any].",
      kind: "string" as const,
      placeholder: row.defaultValue,
      defaultValue: row.defaultValue,
      docsUrl: `${DOCS}ui/configuration`,
      // Only worth a line when it adds something: an alias moved to a concrete
      // id, or a value the catalog cannot resolve. A plain id or CLI alias that
      // resolves to itself is already shown as the value / Default.
      resolvesTo:
        row.alias || row.resolvedModel !== (row.configured ?? row.defaultValue)
          ? {
              model: row.resolvedModel,
              alias: row.alias,
              source: row.source,
              fellBack: row.configured !== null && row.source === "tier-default",
            }
          : undefined,
    })),
  };
}

/** Insert the live Model tiers group right after the Harness group. */
export function withModelTierGroup(
  groups: ConfigCatalogGroup[],
  tiers: ModelTierPreview[] | undefined,
): ConfigCatalogGroup[] {
  const tierGroup = tiers ? modelTierConfigGroup(tiers) : null;
  if (!tierGroup) return groups;
  const at = groups.findIndex((group) => group.id === "harness");
  if (at === -1) return [...groups, tierGroup];
  return [...groups.slice(0, at + 1), tierGroup, ...groups.slice(at + 1)];
}

export const CONFIGURATION_GROUPS: ConfigCatalogGroup[] = [
  {
    id: "steering",
    title: "Steering",
    description:
      "Control whether running tasks can be redirected mid-flight, and how steering messages reach the harness.",
    entries: [
      {
        key: "STEERING_ENABLED",
        label: "Enable steering",
        description: "Master switch for mid-run task steering across harness providers.",
        help: "Enabled by default; turn off to disable new steering requests and worker delivery.",
        kind: "boolean",
        defaultValue: "true",
        docsUrl: `${DOCS}guides/task-steering`,
      },
      {
        key: "SLACK_THREAD_STEERING",
        label: "Slack thread steering",
        description:
          "Target the latest running lead task, the latest active task of any role, or disable thread steering.",
        kind: "enum",
        options: ["off", "lead", "all"],
        defaultValue: "lead",
        docsUrl: `${DOCS}guides/task-steering`,
      },
      {
        key: "SLACK_THREAD_STEERING_MODE",
        label: "Slack steering delivery",
        description:
          "Deliver steering to the harness immediately, or queue it until the agent reaches its next checkpoint.",
        kind: "enum",
        options: ["steer", "queue"],
        defaultValue: "steer",
        docsUrl: `${DOCS}guides/task-steering`,
      },
    ],
  },
  {
    id: "tasks",
    title: "Tasks & sessions",
    description: "How new tasks are named in the dashboard and the sessions sidebar.",
    entries: [
      {
        key: "TASK_AUTO_TITLE_ENABLED",
        label: "Automatic task titles",
        description:
          "Give every new task a short display title from a small model on the internal LLM provider (Claude Haiku through the claude CLI first).",
        help: "A title a person set is never replaced. Off keeps the prompt as the title.",
        kind: "boolean",
        defaultValue: "true",
        docsUrl: `${DOCS}ui/configuration#task-titles`,
      },
      {
        key: "TASK_AUTO_TITLE_MODEL",
        label: "Task title model",
        description:
          "Pin one model for task titles: provider/model-id (anthropic/claude-haiku-5-5, openai/gpt-6-luna, openai-codex/gpt-6-luna, openrouter/deepseek/deepseek-v4.1-flash) or a claude -p alias such as haiku.",
        help: "The pin selects its provider, so an openrouter/ model opts in to OpenRouter. Unset follows the internal LLM provider order.",
        kind: "string",
        placeholder: "haiku",
        docsUrl: `${DOCS}ui/configuration#task-titles`,
      },
      {
        key: "INBOX_ASK_ENABLED",
        label: "What a result needs from you",
        description:
          "In the new Inbox, the model of the task titles reads each finished result of a person's session once and says what it needs from the person.",
        help: "Works only while the new Inbox is on (AS_FF_NEW_INBOX). Off stops the calls.",
        kind: "boolean",
        defaultValue: "true",
        docsUrl: `${DOCS}ui/configuration#what-a-result-needs-from-you`,
      },
      {
        key: "INTERNAL_LLM_PROVIDER",
        label: "Internal LLM provider",
        description:
          "Credential used for task titles, session summaries and LLM memory ratings. auto tries the claude CLI (CLAUDE_CODE_OAUTH_TOKEN), then Anthropic, OpenAI, Codex OAuth, Fireworks and Bedrock, with the harness's own provider first (OpenRouter for pi and opencode).",
        help: "OpenRouter is used only when chosen here, by a pinned openrouter/ model, or by a pi or opencode harness. A named provider is the only one tried. GET /status shows the effective order under internal_ai.",
        kind: "enum",
        options: [
          "auto",
          "claude-cli",
          "anthropic",
          "openai",
          "openai-codex",
          "openrouter",
          "fireworks",
          "amazon-bedrock",
        ],
        defaultValue: "auto",
        docsUrl: `${DOCS}ui/configuration#task-titles`,
      },
      {
        key: "RUNNER_PREP_CONCURRENCY",
        label: "Task prep concurrency",
        description:
          "Claimed tasks each worker prepares at once (memories, parent context, repo refresh, skills, prompt) before their sessions start.",
        help: "1 keeps prep sequential. Tasks in prep count toward the worker's task limit. Workers read it live; an agent-scope value overrides this one.",
        kind: "number",
        defaultValue: "4",
        placeholder: "4",
        docsUrl: `${DOCS}ui/configuration#task-prep-concurrency`,
      },
    ],
  },
  {
    id: "memory",
    title: "Memory",
    description: "Retrieval, ranking, and embedding behaviour for the swarm's long-term memory.",
    entries: [
      {
        key: "MEMORY_HYBRID_SEARCH",
        label: "Hybrid search",
        description:
          "Blend full-text (FTS) matches with vector similarity when searching memories instead of vectors alone.",
        kind: "boolean",
        defaultValue: "true",
        docsUrl: `${DOCS}architecture/memory`,
      },
      {
        key: "MEMORY_GRAPH_EXPANSION",
        label: "Graph expansion",
        description:
          "Pull in 1-hop graph neighbours of the top-ranked memories during retrieval to widen recall.",
        kind: "boolean",
        defaultValue: "true",
        docsUrl: `${DOCS}architecture/memory`,
      },
      {
        key: "MEMORY_LLM_RATER_MODEL",
        label: "LLM rater model",
        description:
          "Model used by the LLM memory raters that score candidate memories for usefulness.",
        kind: "string",
        defaultValue: "haiku",
        placeholder: "haiku",
        docsUrl: `${DOCS}architecture/memory`,
      },
      {
        key: "MEMORY_RECENCY_HALF_LIFE_DAYS",
        label: "Recency half-life",
        description: "Global override for the recency-decay half-life.",
        help: "Leave unset to keep the per-memory-type defaults.",
        kind: "number",
        unit: "days",
        defaultValue: "per-type (180/14/7 days)",
        placeholder: "180",
        docsUrl: `${DOCS}architecture/memory`,
      },
      {
        key: "MEMORY_MIN_SIMILARITY",
        label: "Minimum similarity",
        description:
          "Minimum cosine similarity a memory must reach to be considered a retrieval candidate.",
        kind: "number",
        defaultValue: "0.1",
        placeholder: "0.1",
        docsUrl: `${DOCS}architecture/memory`,
      },
      {
        key: "MEMORY_ACCESS_BOOST_MAX",
        label: "Access boost cap",
        description:
          "Upper bound on the score multiplier applied to frequently and recently accessed memories.",
        kind: "number",
        defaultValue: "1.5",
        placeholder: "1.5",
        docsUrl: `${DOCS}architecture/memory`,
      },
      {
        key: "EMBEDDING_MODEL",
        label: "Embedding model",
        description:
          "Embedding model used to vectorize memories. Changing this invalidates existing vectors — re-embed before relying on search.",
        kind: "string",
        defaultValue: "text-embedding-3-small",
        placeholder: "text-embedding-3-small",
        docsUrl: `${DOCS}architecture/memory`,
      },
      {
        key: "EMBEDDING_QUERY_PREFIX",
        label: "Embedding query prefix",
        description:
          "Text added before each search query. nomic-embed models need 'search_query: '. Changing it on an install with stored memories needs a re-embed.",
        kind: "string",
        defaultValue: "",
        placeholder: "search_query: ",
        docsUrl: `${DOCS}architecture/memory`,
      },
      {
        key: "EMBEDDING_DOCUMENT_PREFIX",
        label: "Embedding document prefix",
        description:
          "Text added before each stored document. nomic-embed models need 'search_document: '. Changing it on an install with stored memories needs a re-embed.",
        kind: "string",
        defaultValue: "",
        placeholder: "search_document: ",
        docsUrl: `${DOCS}architecture/memory`,
      },
      {
        key: "MEMORY_RATERS",
        label: "Active memory raters",
        description:
          "Comma-separated list of memory raters to run — the main lever on memory scoring.",
        help: "Unknown names are skipped; unset enables implicit-citation,explicit-self, while an explicitly empty value disables all raters.",
        kind: "multiselect",
        options: ["explicit-self", "implicit-citation", "llm", "noop"],
        defaultValue: "implicit-citation,explicit-self",
        placeholder: "e.g. implicit-citation",
        docsUrl: `${DOCS}architecture/memory`,
      },
    ],
  },
  {
    id: "heartbeat",
    title: "Heartbeat & crash recovery",
    description:
      "Liveness sweeps, stall-detection thresholds, and how crashed or abandoned tasks are resumed.",
    entries: [
      {
        key: "HEARTBEAT_DISABLE",
        label: "Disable heartbeat",
        description:
          "Turn the heartbeat subsystem off entirely. Stalled tasks will no longer be detected or recovered.",
        kind: "boolean",
        defaultValue: "false",
        restartRequired: true,
      },
      {
        key: "HEARTBEAT_INTERVAL_MS",
        label: "Sweep interval",
        description: "How long the server waits between heartbeat sweeps.",
        kind: "number",
        unit: "ms",
        defaultValue: "90000",
        placeholder: "90000",
        restartRequired: true,
      },
      {
        key: "API_DRAIN_MAX_MS",
        label: "Shutdown drain cap",
        description:
          "When the API is stopped it keeps serving, dispatches no new work, and waits this long for workers to hand off their in-flight tasks before it closes. Off by default (0): set it for deploys that stop the API and the workers together. While it is on, any API restart makes live workers hand off their in-flight tasks. Keep the API's stop grace period above this value. Accepts 0 to 120000.",
        kind: "number",
        unit: "ms",
        defaultValue: "0",
        placeholder: "0",
      },
      {
        key: "HEARTBEAT_STALL_THRESHOLD_MIN",
        label: "Stall threshold",
        description: "Minutes without any task update before a task is classified as stalled.",
        kind: "number",
        unit: "min",
        defaultValue: "30",
        placeholder: "30",
      },
      {
        key: "RUNTIME_STALE_THRESHOLD_MIN",
        label: "Runtime stale threshold",
        description:
          "Minutes without a worker ping before that worker process stops counting as serving its agent.",
        help: "Only applies when multiple runtimes per agent is enabled; an agent whose last live worker expires is marked offline.",
        kind: "number",
        unit: "min",
        defaultValue: "5",
        placeholder: "5",
        docsUrl: `${DOCS}ui/configuration`,
      },
      {
        key: "HEARTBEAT_STALL_NO_SESSION_MIN",
        label: "No-session threshold",
        description:
          "Minutes a claimed task may go without a live session before its worker is presumed dead.",
        kind: "number",
        unit: "min",
        defaultValue: "5",
        placeholder: "5",
      },
      {
        key: "HEARTBEAT_STALL_STALE_HB_MIN",
        label: "Stale-heartbeat threshold",
        description: "Minutes of stale heartbeat that hand a task to the stall classifier.",
        kind: "number",
        unit: "min",
        defaultValue: "15",
        placeholder: "15",
      },
      {
        key: "HEARTBEAT_MAX_AUTO_ASSIGN",
        label: "Max auto-assigns per sweep",
        description: "Upper bound on how many pool tasks a single heartbeat sweep may auto-assign.",
        kind: "number",
        defaultValue: "5",
        placeholder: "5",
      },
      {
        key: "APPROVAL_REQUEST_AUTO_CANCELLATION_DAYS",
        label: "Approval request auto-cancellation (days)",
        description:
          "Pending approval requests with no explicit timeout are cancelled after this many days.",
        help: "Requests with an explicit timeout are never auto-cancelled. 0 disables auto-cancellation.",
        kind: "number",
        unit: "days",
        defaultValue: "7",
        placeholder: "7",
      },
      {
        key: "HEARTBEAT_MAX_RESUME_GENERATIONS",
        label: "Max resume generations",
        description:
          "How many times crash recovery may resume the same task before it escalates instead.",
        kind: "number",
        defaultValue: "3",
        placeholder: "3",
      },
      {
        key: "HEARTBEAT_PIN_CRASH_RESUME",
        label: "Pin crash resumes",
        description:
          "Route a crash-recovery resume back to the original agent instead of returning it to the pool.",
        kind: "boolean",
        defaultValue: "true",
      },
      {
        key: "HEARTBEAT_CHECKLIST_GATE_SCRIPT",
        label: "Checklist gate script",
        description:
          "Name of a global script run as the Lead before each recurring checklist task.",
        help: "It returns { quiet: boolean, reason?, summary? }. A failure, a timeout (60s, credential setup included), or any other shape never skips a task. Unset runs the built-in heartbeat-jev-gate when a global TYPESAFE_API_KEY or OPENROUTER_API_KEY is set, or CLOUDFLARE_API_TOKEN (or CLOUDFLARE_API_KEY) with CLOUDFLARE_ACCOUNT_ID. Set off to turn the gate off.",
        kind: "string",
        defaultValue: "",
        placeholder: "heartbeat-jev-gate",
        docsUrl: `${DOCS}ui/configuration`,
      },
      {
        key: "HEARTBEAT_CHECKLIST_GATE_MODE",
        label: "Checklist gate mode",
        description:
          "shadow creates every checklist task and only tags it heartbeat-gate:<verdict>. enforce skips the task on a quiet verdict and adds the gate's summary to the task on a wake verdict.",
        kind: "enum",
        options: ["shadow", "enforce"],
        defaultValue: "shadow",
        docsUrl: `${DOCS}ui/configuration`,
      },
      {
        key: "POOL_AFFINITY_ENFORCEMENT",
        label: "Enforce pool affinity",
        description:
          "Honour routing affinity (repo, skills, provider) when assigning tasks from the pool.",
        kind: "boolean",
        defaultValue: "true",
      },
    ],
  },
  {
    id: "harness",
    title: "Harness & tools",
    description:
      "The tool surface exposed to workers, plus the model gateway they route through. Provider and model selection are configured per agent, not here — anything set globally would become the default for EVERY agent, so those knobs are deliberately left to each agent's own configuration. The gateway base URL is the exception: it is a deployment-wide routing endpoint, not a model choice.",
    entries: [
      {
        key: "PR_ROOM_REPOS",
        label: "PR room repositories",
        description:
          "Comma-separated owner/repo list requiring a PR room marker before Claude or Codex workers create a pull request.",
        kind: "string",
        defaultValue: "",
        docsUrl: `${DOCS}ui/configuration#pr-rooms`,
      },
      {
        key: "WORKTREE_REAPER_MODE",
        label: "Worktree reaper",
        description:
          "What workers do with the git worktrees agents leave behind. dry-run only logs what it would remove; on removes them; off disables the reaper. New installs start at on; existing installs: dry-run until set.",
        kind: "enum",
        options: ["dry-run", "on", "off"],
        defaultValue: "dry-run",
        docsUrl: `${DOCS}ui/configuration#worktree-reaper`,
      },
      {
        key: "WORKTREE_TTL_HOURS",
        label: "Worktree TTL",
        description:
          "Age after which the sweep removes unowned and pushed-branch worktrees, and deletes the ignored node_modules of held ones.",
        help: "Accepts 1 hour to 90 days.",
        kind: "number",
        unit: "h",
        defaultValue: "72",
        placeholder: "72",
        docsUrl: `${DOCS}ui/configuration#worktree-reaper`,
      },
      {
        key: "WORKTREE_SWEEP_INTERVAL_MINUTES",
        label: "Worktree sweep interval",
        description: "How often each worker runs the worktree TTL sweep.",
        help: "Accepts 5 minutes to 24 hours.",
        kind: "number",
        unit: "min",
        defaultValue: "60",
        placeholder: "60",
        docsUrl: `${DOCS}ui/configuration#worktree-reaper`,
      },
      {
        key: "WORKTREE_REAPER_EXTRA_ROOTS",
        label: "Worktree reaper extra repos",
        description:
          "Comma-separated repository paths the reaper also checks, for clones outside /workspace/personal.",
        kind: "string",
        defaultValue: "",
        docsUrl: `${DOCS}ui/configuration#worktree-reaper`,
      },
      {
        key: "CODEX_OAUTH_KEEP_WARM_MAX_AGE_HOURS",
        label: "Codex OAuth keep-warm age",
        description:
          "The Codex keep-warm sweep refreshes a ChatGPT pool slot once its token is older than this.",
        help: "Accepts 1 to 216.",
        kind: "number",
        unit: "h",
        defaultValue: "120",
        placeholder: "120",
        docsUrl: `${DOCS}ui/configuration#codex-oauth-keep-warm`,
      },
      {
        key: "RUNTIME_POOLS_ENABLED",
        label: "Runtime pools (beta)",
        description:
          "Enable runtime pool and controller configuration. Restart the API to seed built-in controllers.",
        kind: "boolean",
        defaultValue: "false",
        restartRequired: true,
        docsUrl: `${DOCS}ui/configuration#runtime-pools`,
      },
      {
        key: "RUNTIME_DEFAULT_DELIVERY",
        label: "Default worker delivery",
        description: "Default delivery for pools without an explicit mode.",
        help: "Choose poll or push.",
        kind: "enum",
        options: ["poll", "push"],
        defaultValue: "poll",
        docsUrl: `${DOCS}ui/configuration#runtime-pools`,
      },
      {
        key: "RUNTIME_WAKE_GRACE_SEC",
        label: "Runtime wake grace (seconds)",
        description: "Wait for a live worker before assigning a task to a sleeping pool agent.",
        kind: "number",
        unit: "s",
        defaultValue: "15",
        docsUrl: `${DOCS}ui/configuration#runtime-pools`,
      },
      {
        key: "RUNTIME_WAKE_REROUTE_SEC",
        label: "Runtime wake timeout (seconds)",
        description:
          "Release pending wake assignments after this timeout and try another eligible agent.",
        kind: "number",
        unit: "s",
        defaultValue: "600",
        docsUrl: `${DOCS}ui/configuration#runtime-pools`,
      },
      {
        key: "RUNTIME_ROUTING_INTERVAL_MS",
        label: "Runtime routing interval (milliseconds)",
        description: "Check queued tasks at this interval. Zero uses 5000 ms.",
        help: "Positive values below 500 use 500 ms.",
        kind: "number",
        unit: "ms",
        defaultValue: "5000",
        restartRequired: true,
        docsUrl: `${DOCS}ui/configuration#runtime-pools`,
      },
      {
        key: "RUNTIME_SUPERVISOR_INTERVAL_MS",
        label: "Runtime supervisor interval",
        description:
          "Check runtime demand and lifecycle at this interval. Restart the API after changing this value.",
        kind: "number",
        unit: "ms",
        defaultValue: "5000",
        restartRequired: true,
        docsUrl: `${DOCS}ui/configuration#runtime-pools`,
      },
      {
        key: "RUNTIME_WORKER_API_URL",
        label: "Runtime worker API URL",
        description: "API URL reachable by provisioned workers.",
        help: "Controller WORKER_API_URL overrides this fallback.",
        kind: "string",
        defaultValue: "",
        placeholder: "http://api:3013",
        docsUrl: `${DOCS}ui/configuration#runtime-pools`,
      },
      {
        key: "RUNTIME_CONTROLLER_GRACE_SEC",
        label: "Controller disconnect grace",
        description:
          "Preserve runtimes during a remote controller disconnect before recovery and token revocation.",
        kind: "number",
        unit: "s",
        defaultValue: "120",
        docsUrl: `${DOCS}ui/configuration#remote-controllers`,
      },
      {
        key: "RUNTIME_PROVISION_CONCURRENCY",
        label: "Runtime provision concurrency",
        description:
          "Limit simultaneous runtime provisions. Pool capacity, demand reservations, retry deadlines, and circuit checks still apply.",
        kind: "number",
        defaultValue: "8",
        docsUrl: `${DOCS}ui/configuration#runtime-pools`,
      },
      {
        key: "RUNTIME_PER_TASK_EXIT_GRACE_SEC",
        label: "Per-task runtime exit grace",
        description:
          "Preserve a runtime after task completion until runner shutdown or this timeout. The runner can report cost, logs, and context.",
        kind: "number",
        unit: "s",
        defaultValue: "60",
        docsUrl: `${DOCS}ui/configuration#runtime-pools`,
      },
      {
        key: "RUNTIME_PROVISION_TIMEOUT_SEC",
        label: "Runtime registration timeout",
        description: "Terminate a runtime that does not register before this timeout.",
        help: "Each timeout counts as a provision failure.",
        kind: "number",
        unit: "s",
        defaultValue: "300",
        docsUrl: `${DOCS}ui/configuration#runtime-pools`,
      },
      {
        key: "RUNTIME_PROVISION_MAX_ATTEMPTS",
        label: "Runtime provision attempts",
        description: "Fail the oldest waiting task after this many provision failures.",
        help: "Retries wait 30, 90, then 180 seconds.",
        kind: "number",
        defaultValue: "3",
        docsUrl: `${DOCS}ui/configuration#runtime-pools`,
      },
      {
        key: "RUNTIME_CIRCUIT_THRESHOLD",
        label: "Runtime circuit threshold",
        description: "Stop provisioning for a pool after this many consecutive failures.",
        help: "Registration resets the count.",
        kind: "number",
        defaultValue: "5",
        docsUrl: `${DOCS}ui/configuration#runtime-pools`,
      },
      {
        key: "RUNTIME_CIRCUIT_OPEN_MIN",
        label: "Runtime circuit duration",
        description: "Wait this long before one trial provision.",
        help: "Registration closes the circuit. Failure opens the circuit again.",
        kind: "number",
        unit: "min",
        defaultValue: "10",
        docsUrl: `${DOCS}ui/configuration#runtime-pools`,
      },
      {
        key: "RUNTIME_SOCKET_GRACE_SEC",
        label: "Runtime socket grace",
        description: "Wait after a push socket disconnect before checking the provider.",
        help: "A running runtime keeps its tasks.",
        kind: "number",
        unit: "s",
        defaultValue: "60",
        docsUrl: `${DOCS}ui/configuration#runtime-pools`,
      },
      {
        key: "RUNTIME_TOKEN_ROTATE_BEFORE_MIN",
        label: "Runtime token rotation window",
        description: "Drain busy runtimes before their token expires.",
        help: "Terminate idle runtimes so demand can create replacements.",
        kind: "number",
        unit: "min",
        defaultValue: "60",
        docsUrl: `${DOCS}ui/configuration#runtime-pools`,
      },
      {
        key: "RUNTIME_LEASE_RENEW_BEFORE_SEC",
        label: "Runtime lease renewal window",
        description: "Renew wanted E2B runtimes before their lease expires.",
        kind: "number",
        unit: "s",
        defaultValue: "300",
        docsUrl: `${DOCS}ui/configuration#runtime-pools`,
      },
      {
        key: "RUNTIME_E2B_BUILD_TIMEOUT_SEC",
        label: "E2B template build timeout",
        description: "Cancel an E2B template build after this duration.",
        kind: "number",
        unit: "s",
        defaultValue: "600",
        docsUrl: `${DOCS}ui/configuration#runtime-pools`,
      },
      {
        key: "RUNTIME_ROTATE_BEFORE_SEC",
        label: "Runtime rotation window",
        description: "Drain E2B runtimes before their continuous runtime limit.",
        kind: "number",
        unit: "s",
        defaultValue: "600",
        docsUrl: `${DOCS}ui/configuration#runtime-pools`,
      },
      {
        key: "E2B_MAX_CONTINUOUS_SEC", // gitleaks:allow (env var name)
        label: "E2B continuous runtime limit",
        description: "Use 3600 seconds for Hobby or 86400 seconds for Pro.",
        help: "Controller configuration overrides this default.",
        kind: "number",
        unit: "s",
        defaultValue: "3600",
        docsUrl: `${DOCS}ui/configuration#runtime-pools`,
      },
      {
        key: "E2B_API_BASE",
        label: "E2B API endpoint",
        description: "Custom E2B API endpoint for built-in controllers.",
        help: "Controller configuration overrides this fallback.",
        kind: "string",
        defaultValue: "",
        docsUrl: `${DOCS}guides/runtime-pools#e2b-pools`,
      },
      {
        key: "RUNTIME_DOCKER_HOST",
        label: "Seeded Docker socket",
        description:
          "Seed the built-in Docker controller with this Unix socket, even when Docker is offline.",
        help: "Existing controller configuration takes precedence.",
        kind: "string",
        defaultValue: "",
        restartRequired: true,
        docsUrl: `${DOCS}guides/runtime-pools#docker-pools`,
      },
      {
        key: "DOCKER_HOST",
        label: "Docker socket",
        description:
          "Unix socket for built-in Docker controllers. Controller configuration overrides this fallback. Restart the API to seed a controller.",
        kind: "string",
        defaultValue: "unix:///var/run/docker.sock",
        docsUrl: `${DOCS}ui/configuration#runtime-pools`,
      },
      {
        key: "DOCKER_NETWORK",
        label: "Docker network",
        description:
          "Network for provisioned Docker workers. Controller configuration overrides this fallback.",
        kind: "string",
        defaultValue: "",
        placeholder: "swarm-local",
        docsUrl: `${DOCS}ui/configuration#runtime-pools`,
      },
      {
        key: "DOCKER_EXTRA_HOSTS",
        label: "Docker extra hosts",
        description: "Comma-separated host:address entries for provisioned workers.",
        help: "Controller configuration overrides this fallback.",
        kind: "string",
        defaultValue: "",
        placeholder: "service:10.1.0.2,other:10.1.0.3",
        docsUrl: `${DOCS}ui/configuration#runtime-pools`,
      },
      {
        key: "DOCKER_RUNTIME",
        label: "Docker OCI runtime",
        description: "OCI runtime name for provisioned Docker workers, such as runsc or kata.",
        help: "Controller configuration overrides this fallback.",
        kind: "string",
        defaultValue: "",
        placeholder: "runsc",
        docsUrl: `${DOCS}ui/configuration#runtime-pools`,
      },
      {
        key: "DOCKER_HARDENED",
        label: "Docker hardened workers",
        description:
          "Drop all capabilities except the worker entrypoint set, forbid privilege escalation, and disable swap for provisioned Docker workers.",
        help: "Controller configuration overrides this fallback.",
        kind: "boolean",
        defaultValue: "false",
        docsUrl: `${DOCS}ui/configuration#runtime-pools`,
      },
      {
        key: "DOCKER_PIDS_LIMIT",
        label: "Docker PID limit",
        description: "Maximum number of processes in each provisioned Docker worker.",
        help: "Controller configuration overrides this fallback.",
        kind: "string",
        defaultValue: "",
        placeholder: "512",
        docsUrl: `${DOCS}ui/configuration#runtime-pools`,
      },
      {
        key: "CLAUDE_TRUST_PRESEED",
        label: "Claude workspace trust pre-seed",
        description:
          "Mark the session workspace (and the main checkout, for git worktrees) as trusted in ~/.claude.json before each Claude session, so Claude Code does not ignore the repo's .claude/settings.json permissions.",
        kind: "boolean",
        defaultValue: "true",
        restartRequired: false,
        docsUrl: `${DOCS}guides/harness-providers`,
      },
      {
        key: "SWARM_DEV_MODE",
        label: "Dev mode",
        description: "Bypass dashboard version checks for deployments that follow main.",
        help: "Keep the API current with the dashboard. Shows a DEV badge.",
        kind: "boolean",
        defaultValue: "false",
        docsUrl: `${DOCS}ui/configuration#dev-mode`,
      },
      {
        key: "CLAUDE_TRANSPORT",
        label: "Default Claude transport",
        description: "Choose the default Claude execution transport.",
        help: "Agent runtime settings can override it. While unset, agents on Claude Bridge or a custom Claude binary stay on CLI.",
        kind: "enum",
        options: ["cli", "sdk"],
        defaultValue: "sdk",
        docsUrl: `${DOCS}guides/harness-providers`,
      },
      {
        key: "TASK_TOOL_PRELOAD_ENABLED",
        label: "Preload task tools (proposal)",
        description: "Load selected swarm tools without a tool search in Claude sessions.",
        help: "Uses the task type or schedule in Task tool manifests. Takes effect on new MCP sessions.",
        kind: "boolean",
        defaultValue: "true",
        docsUrl: `${DOCS}ui/configuration`,
      },
      {
        key: "TASK_TOOL_MANIFESTS",
        label: "Task tool manifests",
        description:
          "JSON maps named taskTypes and schedules to arrays of up to 16 swarm tool names.",
        help: "A schedule entry overrides its task type. Requires Preload task tools; other tools remain searchable.",
        kind: "json",
        defaultValue: "{}",
        docsUrl: `${DOCS}ui/configuration`,
      },
      {
        key: "PI_TOOL_DEFERRAL",
        label: "Defer pi swarm tools",
        description:
          "pi workers only. Keep the core lifecycle tools and any task-manifest tools in the tool list, and load the rest, plus installed MCP server tools, through pi's tool_search. Cuts the tool schema sent with every pi request. On by default; turn off to declare every tool up front. Takes effect on the worker's next task.",
        kind: "boolean",
        defaultValue: "true",
        docsUrl: `${DOCS}guides/harness-providers`,
      },
      {
        key: "PI_CODEMODE",
        label: "pi codemode (pilot)",
        description:
          "pi workers only. Add pi's codemode tool, a JavaScript sandbox in the worker whose scripts call tools, so one call can fan out many tool calls.",
        help: "Declared tools stay declared. Applies to every pi session when on. Off by default. Takes effect on the worker's next task.",
        kind: "boolean",
        defaultValue: "false",
        docsUrl: `${DOCS}guides/harness-providers`,
      },
      {
        key: "CURSOR_NATIVE_SYSTEM_PROMPT",
        label: "Cursor native system prompt",
        description:
          "cursor workers only. Pass the swarm prompt as Cursor's systemPrompt, replacing Cursor's own.",
        help: "Cursor enables this per account; when it rejects the option, the session falls back to carrying the prompt in the first message. Off by default (first-message path). Takes effect on the worker's next task.",
        kind: "boolean",
        defaultValue: "false",
        docsUrl: `${DOCS}guides/harness-providers`,
      },
      {
        key: "PI_CODEMODE_MODELS",
        label: "pi codemode model access (pilot)",
        description:
          "pi workers only. Let codemode scripts call pi's models API: classifiers and image generation. Does nothing unless pi codemode is on. Model usage from scripts counts toward the session cost. Off by default. Takes effect on the worker's next task.",
        kind: "boolean",
        defaultValue: "false",
        docsUrl: `${DOCS}guides/harness-providers`,
      },
      {
        key: "SCRIPTS_ONLY_MCP",
        label: "Scripts-only MCP",
        description:
          "Restrict workers to the scripts tool surface instead of the full MCP tool registry.",
        kind: "boolean",
        defaultValue: "false",
        docsUrl: `${DOCS}guides/scripts-only-mode`,
      },
      {
        key: "MULTI_RUNTIME_ENABLED",
        label: "Multiple runtimes per agent",
        description: "Let several worker processes serve one agent.",
        help: "Each process is tracked separately with its own capacity and liveness, and the agent's task limit moves to its AGENT_MAX_TASKS setting instead of being overwritten by whichever worker registered last. Enabled by default; turn off for legacy single-worker registration.",
        kind: "boolean",
        defaultValue: "true",
        docsUrl: `${DOCS}ui/configuration`,
      },
      {
        key: "CAPABILITIES",
        label: "Capability surface",
        description:
          "Comma-separated list of MCP capability groups exposed to workers (core, tasks, scripts, memory, workflows, …).",
        help: "Leave unset for the standard default surface; there is no wildcard value.",
        kind: "string",
        placeholder: "core,tasks,scripts,memory,workflows",
      },
      {
        key: "SWARM_ENABLED_TOOLS",
        label: "MCP tool allowlist",
        description: "Comma-separated MCP tool names to expose to workers.",
        help: "When set, workers see exactly these tools, ignoring the capability surface and scripts-only mode. Unknown names are logged and skipped; an empty list is ignored. Leave unset for the normal surface. Applies on each agent's next MCP session; an agent-scoped value overrides this one.",
        kind: "string",
        placeholder: "get-tasks,store-progress,script-run",
        docsUrl: `${DOCS}guides/agent-capabilities`,
      },
      {
        key: "OPENROUTER_BASE_URL",
        label: "OpenAI-compatible model gateway",
        description:
          "Base URL every OpenRouter consumer calls — the OpenCode and pi-mono harness sessions, model refreshes, and the internal summarizers. Point it at any gateway that serves OpenRouter-compatible GET /models and POST /chat/completions (OpenRouter itself, OrcaRouter, or a self-hosted proxy) to route model traffic through it. This is a deployment-wide routing endpoint, not a per-agent model choice: it changes where requests go, not which model is selected. The gateway's credential stays in OPENROUTER_API_KEY on the Secrets page. Leave blank for openrouter.ai. Takes effect on each worker's next task; no restart.",
        kind: "string",
        defaultValue: "https://openrouter.ai/api/v1",
        placeholder: "https://openrouter.ai/api/v1",
        docsUrl: `${DOCS}guides/provider-auth/model-gateways`,
      },
      {
        key: "PROVIDER_MODEL_DISCOVERY",
        label: "Gateway model limit discovery",
        description:
          "Opt in to credential-scoped LiteLLM limits for new embedded OpenCode sessions. JSON maps provider IDs to mode, exact inference baseURL, optional semantics and limits. Empty object disables discovery. No credentials or discovered inventories belong here.",
        kind: "json",
        defaultValue: "{}",
        docsUrl: `${DOCS}guides/provider-auth/model-gateways#model-limit-discovery`,
      },
      {
        key: "OPENROUTER_APP_ATTRIBUTION",
        label: "OpenRouter app attribution",
        description:
          "Sends OpenRouter's app attribution headers (HTTP-Referer https://agent-swarm.dev, X-OpenRouter-Title Agent Swarm, X-OpenRouter-Categories personal-agent,cloud-agent) on requests that go straight to openrouter.ai, so the usage counts toward the Agent Swarm app. Gateways and other hosts never get them. Turn off to send no attribution, for example to credit your own OpenRouter app. Takes effect on each worker's next task; no restart.",
        kind: "boolean",
        defaultValue: "true",
        docsUrl: `${DOCS}guides/provider-auth/model-gateways#app-attribution`,
      },
      {
        key: "WORKER_API_READY_TIMEOUT_SECONDS",
        label: "API readiness timeout (s)",
        description:
          "How long docker-entrypoint.sh waits for the control-plane API's /health endpoint before exiting the worker/lead container non-zero. This is a bootstrap-only setting read from the container's environment before the API is reachable — saving a value here documents and validates the intended deployment env var, it cannot affect a container that is already waiting.",
        kind: "number",
        unit: "s",
        defaultValue: "90",
        placeholder: "90",
        restartRequired: true,
        docsUrl: `${DOCS}ui/configuration`,
      },
      {
        key: "CONTEXT_PREAMBLE_MAX_TOKENS",
        label: "Context preamble cap (tokens)",
        description:
          "Token budget for the follow-up context preamble prepended to a child task's prompt, at ~4 chars/token. Bounds how much parent/ancestor task context (and prior tool-call summary) a follow-up task sees, uniformly across every harness provider. Raising it lets a follow-up carry more prior context at the cost of a larger prompt; keep it well below the target model's context window to avoid the SIGTERM-143 context-saturation failure mode. Read once at process start.",
        kind: "number",
        defaultValue: "2000",
        placeholder: "2000",
        restartRequired: true,
        docsUrl: `${DOCS}ui/configuration`,
      },
      {
        key: "CONTEXT_BOUND_NOTE_TOKENS",
        label: "Context-bound note threshold (tokens)",
        description:
          "When a worker session's latest main-thread request reaches this many tokens (input + cache read + cache write), the session gets one note per task telling it to finish the current step, store progress, and complete or defer instead of starting new exploration.",
        help: "Claude, Codex, pi, OpenCode, Amp and Claude Managed sessions get it. The note never blocks a tool call. Off by default: unset, empty, 0 or an invalid value means no note. Applies to new sessions. To try it on one agent first, set an agent-scoped row instead of this global one.",
        kind: "number",
        defaultValue: "off",
        placeholder: "200000",
        docsUrl: `${DOCS}ui/configuration`,
      },
      {
        key: "CLAUDE_PROMPT_CACHE_TTL_DYNAMIC",
        label: "Dynamic prompt cache TTL (Claude)",
        description:
          "Off by default (1h). New Claude sessions use 5m if the agent had tool activity or another session registered or sent a heartbeat in the last 4 minutes. Otherwise they use 1h. Silent heartbeats count. Switching from 1h to 5m can require rewriting the prompt even if it was just cached. An explicit CLAUDE_CODE_PROMPT_CACHE_TTL row beats this rule. Claude Code reads the TTL at session start only, so keep an agent with long waits inside one session (for example on CI) on 1h: set an agent-scoped CLAUDE_CODE_PROMPT_CACHE_TTL=1h row, or turn this on per agent instead of globally. Applies to new sessions.",
        kind: "boolean",
        defaultValue: "false",
        docsUrl: `${DOCS}ui/configuration`,
      },
      {
        key: "MODEL_WINDOW_EXHAUSTED_POLICY",
        label: "Model window exhausted policy",
        description:
          "What a worker does when every Claude key has exhausted the weekly window of the task model. fail: fail the task with the reset time. fallback: pick a key at random, legacy behaviour.",
        kind: "enum",
        options: ["fail", "fallback"],
        defaultValue: "fail",
        restartRequired: false,
        docsUrl: `${DOCS}ui/configuration`,
      },
      {
        key: "CREDENTIAL_SELECTION_STRATEGY",
        label: "Credential selection strategy",
        description:
          "How a worker picks a key from a pooled credential. pace (default): the key furthest under even use of its windows first, so quota that resets soon gets used. usage: the lowest-utilization key first.",
        kind: "enum",
        options: ["pace", "usage"],
        defaultValue: "pace",
        restartRequired: false,
        docsUrl: `${DOCS}guides/harness-configuration`,
      },
      {
        key: "MODEL_LATEST_SOAK_DAYS",
        label: "latest: alias soak",
        description:
          "A `latest:...@stable` tier value skips models released fewer than this many days ago.",
        help: "0 disables the soak. Preview ids and unpriced models are always skipped on @stable.",
        kind: "number",
        unit: "days",
        defaultValue: "2",
        placeholder: "2",
        docsUrl: `${DOCS}ui/configuration`,
      },
      {
        key: "MODEL_AUTO_UPGRADE",
        label: "Auto-upgrade latest: aliases",
        description:
          "When off, every `latest:` alias stays on the model it last resolved to, even after a newer model lands in the catalog.",
        help: "Turn back on to let aliases move again.",
        kind: "boolean",
        defaultValue: "true",
        docsUrl: `${DOCS}ui/configuration`,
      },
    ],
  },
  {
    id: "database",
    title: "Database",
    description: "Safety controls for database queries and retention of non-critical log tables.",
    entries: [
      {
        key: "SESSION_LOG_RETENTION_DAYS",
        label: "Session log retention",
        description:
          "Delete session_logs rows older than this many days. New installs start at 30 days; reset to turn this sweep off. Existing installs: off until set. Deletion permanently removes session transcripts.",
        kind: "number",
        unit: "days",
        placeholder: "30",
        docsUrl: `${DOCS}guides/deployment#database-retention`,
      },
      {
        key: "AGENT_LOG_RETENTION_DAYS",
        label: "Agent log retention",
        description:
          "Delete agent_log rows older than this many days. New installs start at 90 days; reset to turn this sweep off. Existing installs: off until set. Deletion permanently removes task and agent history.",
        kind: "number",
        unit: "days",
        placeholder: "90",
        docsUrl: `${DOCS}guides/deployment#database-retention`,
      },
      {
        key: "EVENTS_RETENTION_DAYS",
        label: "Event retention",
        description:
          "Delete events rows older than this many days. New installs start at 90 days; reset to turn this sweep off. Existing installs: off until set. Aggregate event totals become retention-window totals.",
        kind: "number",
        unit: "days",
        placeholder: "90",
        docsUrl: `${DOCS}guides/deployment#database-retention`,
      },
      {
        key: "CONTEXT_VERSIONS_KEEP_LATEST",
        label: "Context version retention",
        description:
          "Keep only this many newest context_versions rows per agent and field. The newest version is never deleted. New installs start at 100; reset to turn this sweep off. Existing installs: off until set. Deletion permanently removes older profile history.",
        kind: "number",
        placeholder: "100",
        docsUrl: `${DOCS}guides/deployment#database-retention`,
      },
      {
        key: "SCRIPT_RUNS_RETENTION_DAYS",
        label: "Script run retention",
        description:
          "Delete finished script_runs rows (completed, failed, cancelled, aborted) older than this many days, with their journal. Running and paused runs and runs with an idempotency key are kept. New installs start at 30 days; reset to turn this sweep off. Existing installs: off until set. Deletion permanently removes script run source, args and output.",
        kind: "number",
        unit: "days",
        placeholder: "30",
        docsUrl: `${DOCS}guides/deployment#database-retention`,
      },
      {
        key: "WORKFLOW_RUNS_RETENTION_DAYS",
        label: "Workflow run retention",
        description:
          "Delete terminal workflow runs this many days after completion, with their steps and unused definition snapshots. Active runs and trees with a live or recent descendant are kept. Tasks and trigger deduplication survive. New installs start at 30 days; reset to turn this sweep off. Existing installs: off until set. Deleted run links return 404.",
        kind: "number",
        unit: "days",
        placeholder: "30",
        docsUrl: `${DOCS}guides/deployment#database-retention`,
      },
      {
        key: "SESSION_TOKENS_RETENTION_DAYS",
        label: "Session token retention",
        description:
          "Delete session tokens revoked or expired more than this many days ago. Auth already rejects them; the window keeps recent rows for debugging a rejected request. New installs start at 7 days; reset to turn this sweep off. Existing installs: off until set.",
        kind: "number",
        unit: "days",
        placeholder: "7",
        docsUrl: `${DOCS}guides/deployment#database-retention`,
      },
      {
        key: "OBJECT_EVENTS_RETENTION_DAYS",
        label: "Pull request and issue event retention",
        description:
          "Delete what happened to pull requests and issues (opened, approved, merged) more than this many days ago. New installs start at 90 days; reset to turn this sweep off. Existing installs: off until set. Events of things that nothing in the swarm links to are always deleted after 7 days.",
        kind: "number",
        unit: "days",
        placeholder: "90",
        docsUrl: `${DOCS}guides/deployment#database-retention`,
      },
      {
        key: "DB_RETENTION_DRY_RUN",
        label: "Database retention dry run",
        description:
          "Count rows that enabled retention policies would delete, without deleting them. Use this before the first production activation.",
        kind: "boolean",
        defaultValue: "false",
        docsUrl: `${DOCS}guides/deployment#database-retention`,
      },
      {
        key: "DB_RETENTION_TICK_BUDGET_MS",
        label: "Retention tick budget",
        description:
          "Wall-clock budget for one retention sweep tick, shared evenly across enabled tables.",
        help: "Accepts 1000 to 300000.",
        kind: "number",
        unit: "ms",
        defaultValue: "30000",
        placeholder: "30000",
        docsUrl: `${DOCS}guides/deployment#database-retention`,
      },
      {
        key: "DB_RETENTION_CATCHUP_INTERVAL_MS",
        label: "Retention catch-up interval",
        description: "Delay before the next retention tick when a table is still undrained.",
        help: "The normal cadence stays hourly once every enabled table is drained. Accepts 5000 to 3600000.",
        kind: "number",
        unit: "ms",
        defaultValue: "60000",
        placeholder: "60000",
        docsUrl: `${DOCS}guides/deployment#database-retention`,
      },
      {
        key: "DB_RETENTION_MAX_STATEMENT_MS",
        label: "Retention statement target",
        description:
          "Target ceiling for one retention DELETE statement, measured as driver execution time.",
        help: "The adaptive batch sizer tunes its batch size against this. Accepts 25 to 5000.",
        kind: "number",
        unit: "ms",
        defaultValue: "250",
        placeholder: "250",
        docsUrl: `${DOCS}guides/deployment#database-retention`,
      },
      {
        key: "DB_QUERY_BOUNDED_ENABLED",
        label: "Bounded query execution",
        description:
          "Run db-query in a short-lived child process with a hard wall-clock timeout, instead of in-process with no timeout. On by default — turning this off restores the pre-fix unbounded behaviour and logs a startup-class warning.",
        kind: "boolean",
        defaultValue: "true",
      },
      {
        key: "DB_QUERY_WORKER_POOL_ENABLED",
        label: "Query worker pool",
        description:
          "Reuse long-lived child processes for bounded db-query instead of spawning one per query (saves roughly 65 ms per call).",
        help: "On by default; turn it off to spawn a fresh child per query. Only applies while bounded execution is on.",
        kind: "boolean",
        defaultValue: "true",
      },
      {
        key: "DB_QUERY_HTTP_BUDGET_MS",
        label: "HTTP query budget",
        description:
          "Wall-clock budget for a /api/db-query request before its child process is killed.",
        help: "Only applies while bounded execution is on.",
        kind: "number",
        unit: "ms",
        defaultValue: "10000",
        placeholder: "10000",
      },
      {
        key: "DB_QUERY_HTTP_MAX_ROWS",
        label: "HTTP row cap",
        description:
          "Maximum rows returned by /api/db-query, regardless of how many the query matched.",
        kind: "number",
        defaultValue: "1000",
        placeholder: "1000",
      },
      {
        key: "DB_QUERY_MCP_BUDGET_MS",
        label: "MCP query budget",
        description:
          "Wall-clock budget for the MCP db-query tool before its child process is killed.",
        help: "Only applies while bounded execution is on.",
        kind: "number",
        unit: "ms",
        defaultValue: "5000",
        placeholder: "5000",
      },
      {
        key: "DB_QUERY_MCP_MAX_ROWS",
        label: "MCP row cap",
        description:
          "Maximum rows returned by the MCP db-query tool, regardless of how many the query matched.",
        kind: "number",
        defaultValue: "100",
        placeholder: "100",
      },
      {
        key: "DB_QUERY_CONCURRENCY_CAP",
        label: "Concurrent query cap",
        description:
          "Maximum bounded db-query executions in flight at once, across HTTP and MCP callers. Each in-flight query can peak around 200MB; the default of 3 is sized against a 1 GiB API pod memory limit. Raise it only if the API pod has more memory headroom.",
        kind: "number",
        defaultValue: "3",
        placeholder: "3",
      },
      {
        key: "APPS_JSON_COLUMN_MAX_BYTES",
        label: "App json column size cap",
        description:
          "Maximum serialized size in bytes of a Swarm Apps json column value or default.",
        help: "Default 262144 (256 KB); accepts 1024 through 16777216 (16 MB). Applies on the next config reload.",
        kind: "number",
        defaultValue: "262144",
        placeholder: "262144",
        docsUrl: `${DOCS}apps/concepts`,
      },
      {
        key: "APPS_MAX_MODELS",
        label: "App table cap",
        description: "Maximum number of models (tables) in one Swarm Apps definition.",
        help: "Default 50; accepts 1 through 1000. Checked when a definition is saved; saved apps over a lowered cap keep working. Applies on the next config reload.",
        kind: "number",
        defaultValue: "50",
        placeholder: "50",
        docsUrl: `${DOCS}apps/concepts`,
      },
      {
        key: "APPS_MAX_COLUMNS_PER_MODEL",
        label: "App column cap",
        description: "Maximum number of columns per Swarm Apps model (table).",
        help: "Default 200; accepts 1 through 1000. Checked when a definition is saved. Applies on the next config reload.",
        kind: "number",
        defaultValue: "200",
        placeholder: "200",
        docsUrl: `${DOCS}apps/concepts`,
      },
      {
        key: "APPS_MAX_ACTIONS",
        label: "App action cap",
        description: "Maximum number of actions in one Swarm Apps definition.",
        help: "Default 100; accepts 1 through 1000. Checked when a definition is saved. Applies on the next config reload.",
        kind: "number",
        defaultValue: "100",
        placeholder: "100",
        docsUrl: `${DOCS}apps/concepts`,
      },
    ],
  },
  {
    id: "integrations",
    title: "Integrations",
    description:
      "Kill switches for the built-in integrations. Credentials themselves are managed on the Integrations page.",
    entries: [
      {
        key: "MCP_USER_EVENTS_ENABLED",
        label: "User MCP events",
        description: "Offer MCP Events webhooks (task.completed, task.failed) on /mcp-user.",
        help: "Enabled by default; turn off to stop advertising the capability, answer events/* with method not found, and stop deliveries.",
        kind: "boolean",
        defaultValue: "true",
        docsUrl: `${DOCS}guides/mcp-events`,
      },
      {
        key: "SLACK_MODE",
        label: "Slack transport",
        description:
          "Both modes require a bot token. Socket Mode also requires an app-level token.",
        help: "HTTP requires a signing secret and delivers events, slash commands, and interactivity to /api/integrations/slack/events.",
        kind: "enum",
        options: ["socket", "http"],
        defaultValue: "socket",
        docsUrl: `${DOCS}integrations/slack`,
      },
      {
        key: "SLACK_DISABLE",
        label: "Disable Slack",
        description:
          "Stop the Slack handler from starting. Credentials stay untouched — manage them on the Integrations page.",
        kind: "boolean",
        defaultValue: "false",
        docsUrl: `${DOCS}integrations/slack`,
      },
      {
        key: "SLACK_ALLOW_DEV_SOCKET_MODE",
        label: "Allow Slack in development",
        description:
          "Explicitly allow a development API process to open a Slack Socket Mode connection. Keep this off unless the development process must consume events from the configured Slack app.",
        kind: "boolean",
        defaultValue: "false",
        docsUrl: `${DOCS}integrations/slack`,
      },
      {
        key: "SLACK_RENDER_V2",
        label: "Slack thread renderer v2",
        description: "Use streamed outcome cards and an optional task tree in each Slack thread.",
        help: "Turn off to use the legacy per-task message renderer.",
        kind: "boolean",
        defaultValue: "true",
        docsUrl: `${DOCS}integrations/slack`,
      },
      {
        key: "SLACK_RENDER_V2_TASK_TREE_ENABLED",
        label: "Show task tree in Slack threads",
        description:
          "Post and update a message showing tasks and their status in each Slack thread.",
        help: "Requires Slack thread renderer v2.",
        kind: "boolean",
        defaultValue: "true",
        docsUrl: `${DOCS}integrations/slack`,
      },
      {
        key: "SLACK_REPLY_FOOTER_ENABLED",
        label: "Show Slack reply footer",
        description: "Show task details below Slack replies, including the task link.",
        kind: "boolean",
        defaultValue: "true",
        docsUrl: `${DOCS}integrations/slack#outcome-cards-and-message-provenance`,
      },
      {
        key: "SLACK_RENDER_V2_DELEGATION",
        label: "Slack delegated-result delivery",
        description:
          "Master switch for deferred ask conclusion, child result cards, and the closure-based reaction gate.",
        help: "Requires SLACK_RENDER_V2. Off reverts to the legacy per-ask outcome card on the next tick.",
        kind: "boolean",
        defaultValue: "false",
        docsUrl: `${DOCS}guides/slack-integration`,
      },
      {
        key: "SLACK_RENDER_V2_QUIET_LEAD_THREADS",
        label: "Quiet Lead threads in Slack",
        description:
          "Post only the Lead's replies in Slack threads: no card for a Lead follow-up that ends without a reply.",
        help: "The task tree still shows it. Requires Slack thread renderer v2.",
        kind: "boolean",
        defaultValue: "false",
        docsUrl: `${DOCS}ui/configuration#quiet-lead-threads-in-slack`,
      },
      {
        key: "UI_SPEC_ENABLED",
        label: "Rich result cards",
        description:
          "Let agents attach a json-render card (uiSpec) to a task result, rendered on the Slack outcome card and in the session view.",
        help: "Agents get the rich-card prompt section. On by default. Off: store-progress ignores uiSpec, Slack and text-only surfaces skip the card, and the section is dropped.",
        kind: "boolean",
        defaultValue: "true",
        docsUrl: `${DOCS}guides/slack-integration`,
      },
      {
        key: "UI_SPEC_ACTIONS_ENABLED",
        label: "Rich card action buttons",
        description:
          "Allow Button elements in result cards, each naming a follow-up action the card declares.",
        help: "Requires UI_SPEC_ENABLED. On by default. Off refuses a card with a Button; LinkButton always works.",
        kind: "boolean",
        defaultValue: "true",
        docsUrl: `${DOCS}guides/slack-integration`,
      },
      {
        key: "UI_SPEC_SCRIPT_ACTIONS",
        label: "Card script actions",
        description:
          "Comma-separated name@contentHash pins (12+ hex chars of the script's contentHash) of global scripts a card Button may re-run. A script edit disarms its cards until you re-pin it. Only an admin user token or dashboard session can change it; the shared API key cannot. Empty turns script actions off.",
        kind: "string",
        defaultValue: "",
        docsUrl: `${DOCS}ui/configuration#card-script-actions`,
      },
      {
        key: "SLACK_TASK_WATCHER_INTERVAL_MS",
        label: "Task watcher interval",
        description:
          "Time between Slack task watcher ticks. Under the v2 renderer every third tick is the full reconcile; task events render their own thread in between.",
        help: "Inbound mentions do not wait on it.",
        kind: "number",
        unit: "ms",
        defaultValue: "10000",
        placeholder: "10000",
        restartRequired: true,
        docsUrl: `${DOCS}guides/slack-integration`,
      },
      {
        key: "SLACK_CONCLUSION_SETTLE_SEC",
        label: "Conclusion settle window",
        description:
          "Quiet seconds after every member of an ask's closure goes terminal before the conclusion card posts.",
        help: "Absorbs the gap between a child's terminal write and its follow-up task.",
        kind: "number",
        unit: "s",
        defaultValue: "10",
        placeholder: "10",
        docsUrl: `${DOCS}guides/slack-integration`,
      },
      {
        key: "SLACK_CARD_MERGE_WINDOW_SEC",
        label: "Follow-up card merge window",
        description:
          "Seconds after a Lead card posts during which a Lead follow-up edits that card instead of posting a new reply. Slack sends no notification for an edit, so a slower follow-up posts a new reply and the earlier card is deleted.",
        kind: "number",
        unit: "s",
        defaultValue: "120",
        placeholder: "120",
        docsUrl: `${DOCS}integrations/slack`,
      },
      {
        key: "SLACK_CONCLUSION_TIMEOUT_MIN",
        label: "Conclusion timeout",
        description:
          "Idle minutes before an ask's closure concludes with unfinished work, posting a timeout card and a warning reaction.",
        help: "Last-resort backstop behind heartbeat stall remediation.",
        kind: "number",
        unit: "min",
        defaultValue: "240",
        placeholder: "240",
        docsUrl: `${DOCS}guides/slack-integration`,
      },
      {
        key: "SLACK_TREE_STALL_MIN",
        label: "Tree stall threshold",
        description:
          "Minutes without a task update before the thread tree shows a stalled glyph for that task.",
        kind: "number",
        unit: "min",
        defaultValue: "15",
        placeholder: "15",
        docsUrl: `${DOCS}guides/slack-integration`,
      },
      {
        key: "SLACK_REACTION_ACCEPTED",
        emptyDisablesIcon: true,
        label: "Accepted-message reaction",
        description:
          "Slack emoji shortcode the bot adds when a task is accepted from a channel mention, thread reply, follow-up or assistant DM.",
        help: "Bare name or :name:. Lowercase letters, digits, _ + ' -. Custom workspace emoji work by name. If Slack rejects the name, the default icon is used.",
        kind: "string",
        defaultValue: "eyes",
        docsUrl: `${DOCS}integrations/slack`,
      },
      {
        key: "SLACK_REACTION_BUFFERED",
        emptyDisablesIcon: true,
        label: "Buffered-message reaction",
        description:
          "Slack emoji shortcode the bot adds when message 2 and later arrive in an additive buffer window.",
        help: "Bare name or :name:. Lowercase letters, digits, _ + ' -. Custom workspace emoji work by name. If Slack rejects the name, the default icon is used.",
        kind: "string",
        defaultValue: "heavy_plus_sign",
        docsUrl: `${DOCS}integrations/slack`,
      },
      {
        key: "SLACK_REACTION_NOW",
        emptyDisablesIcon: true,
        label: "Instant-flush reaction",
        description: "Slack emoji shortcode the bot adds when the !now command flushes the buffer.",
        help: "Bare name or :name:. Lowercase letters, digits, _ + ' -. Custom workspace emoji work by name. If Slack rejects the name, the default icon is used.",
        kind: "string",
        defaultValue: "zap",
        docsUrl: `${DOCS}integrations/slack`,
      },
      {
        key: "SLACK_REACTION_STEERED",
        emptyDisablesIcon: true,
        label: "Steering-accepted reaction",
        description:
          "Slack emoji shortcode the bot adds when a thread message is accepted as steering for a running task.",
        help: "Bare name or :name:. Lowercase letters, digits, _ + ' -. Custom workspace emoji work by name. If Slack rejects the name, the default icon is used.",
        kind: "string",
        defaultValue: "speech_balloon",
        docsUrl: `${DOCS}integrations/slack`,
      },
      {
        key: "SLACK_REACTION_COMPLETED",
        emptyDisablesIcon: true,
        label: "Completed-task reaction",
        description:
          "Slack emoji shortcode the bot adds when every task linked to the trigger message reached status completed.",
        help: "Bare name or :name:. Lowercase letters, digits, _ + ' -. Custom workspace emoji work by name. Change this when another tool in the workspace acts on the default emoji. If Slack rejects the name, the default icon is used.",
        kind: "string",
        defaultValue: "white_check_mark",
        docsUrl: `${DOCS}integrations/slack`,
      },
      {
        key: "SLACK_REACTION_FAILED",
        emptyDisablesIcon: true,
        label: "Failed-task reaction",
        description:
          "Slack emoji shortcode the bot adds when any linked task reached failed, cancelled or superseded.",
        help: "Bare name or :name:. Lowercase letters, digits, _ + ' -. Custom workspace emoji work by name. If Slack rejects the name, the default icon is used.",
        kind: "string",
        defaultValue: "x",
        docsUrl: `${DOCS}integrations/slack`,
      },
      {
        key: "SLACK_REACTION_SKIPPED",
        emptyDisablesIcon: true,
        label: "Skipped-message reaction",
        description:
          "Slack emoji shortcode the bot adds when it decides a message is not its to answer: every linked task ended skipped, or a pre.task.create extension blocked the task.",
        help: "Posts nothing to the thread. Bare name or :name:. Lowercase letters, digits, _ + ' -. Custom workspace emoji work by name. If Slack rejects the name, the default icon is used.",
        kind: "string",
        defaultValue: "mute",
        docsUrl: `${DOCS}integrations/slack`,
      },
      {
        key: "SLACK_STATUS_ICON_COMPLETED",
        emptyDisablesIcon: true,
        label: "Completed status icon",
        description:
          "Slack emoji shortcode for the done glyph in thread text: task tree, thread header and outcome cards.",
        help: "Bare name or :name:, same rules as the reaction keys. Unset uses the stock check mark. Empty disables the icon. Unlike reactions there is no fallback: a name the workspace lacks renders as literal :name:.",
        kind: "string",
        defaultValue: "white_check_mark",
        docsUrl: `${DOCS}integrations/slack`,
      },
      {
        key: "VCS_LINK_POLL_MINUTES",
        label: "Pull request check interval",
        description:
          "How often the swarm asks GitHub, GitLab, Bitbucket or Azure DevOps about the pull requests its tasks work on, to learn that one opened, merged, closed or finished its checks.",
        help: "Repositories whose webhooks already send check results are read once per pull request at most. At most 50 pull requests per run. 0 turns it off.",
        kind: "number",
        unit: "min",
        defaultValue: "15",
        docsUrl: `${DOCS}integrations/github`,
      },
      {
        key: "GITHUB_DISABLE",
        label: "Disable GitHub",
        description:
          "Stop the GitHub handler from starting. Credentials stay untouched — manage them on the Integrations page.",
        kind: "boolean",
        defaultValue: "false",
        docsUrl: `${DOCS}integrations/github`,
      },
      {
        key: "GITLAB_DISABLE",
        label: "Disable GitLab",
        description:
          "Stop the GitLab handler from starting. Credentials stay untouched — manage them on the Integrations page.",
        kind: "boolean",
        defaultValue: "false",
        docsUrl: `${DOCS}integrations/gitlab`,
      },
      {
        key: "BITBUCKET_DISABLE",
        label: "Disable Bitbucket",
        description: "Stop the Bitbucket handler from starting.",
        help: "Credentials stay untouched — manage them on the Integrations page.",
        kind: "boolean",
        defaultValue: "false",
        docsUrl: `${DOCS}integrations/bitbucket`,
      },
      {
        key: "LINEAR_DISABLE",
        label: "Disable Linear",
        description:
          "Stop the Linear handler from starting. Credentials stay untouched — manage them on the Integrations page.",
        kind: "boolean",
        defaultValue: "false",
        docsUrl: `${DOCS}integrations/linear`,
      },
      {
        key: "JIRA_DISABLE",
        label: "Disable Jira",
        description:
          "Stop the Jira handler from starting. Credentials stay untouched — manage them on the Integrations page.",
        kind: "boolean",
        defaultValue: "false",
        docsUrl: `${DOCS}integrations/jira`,
      },
      {
        key: "AZURE_DEVOPS_WORKITEM_STATE_STARTED",
        label: "Azure Boards state on task start",
        description:
          "State to set on the linked Azure Boards work item when its swarm task starts.",
        help: "For example, Active (Agile), Committed (Scrum) or Doing (Basic). Names depend on the project process. Empty leaves the state alone.",
        kind: "string",
        defaultValue: "",
        placeholder: "Doing",
        docsUrl: `${DOCS}integrations/azure-devops`,
      },
      {
        key: "AZURE_DEVOPS_WORKITEM_STATE_DONE",
        label: "Azure Boards state on task completion",
        description:
          "State to set on the linked Azure Boards work item when its swarm task completes.",
        help: "For example, Resolved or Closed (Agile), Done (Scrum, Basic). Empty leaves the state alone.",
        kind: "string",
        defaultValue: "",
        placeholder: "Done",
        docsUrl: `${DOCS}integrations/azure-devops`,
      },
      {
        key: "AGENTMAIL_DISABLE",
        label: "Disable AgentMail",
        description: "Stop the AgentMail handler from starting.",
        help: "Credentials stay untouched — manage them on the Integrations page.",
        kind: "boolean",
        defaultValue: "false",
        docsUrl: `${DOCS}integrations/agentmail`,
      },
      {
        key: "CHAT_SDK_ENABLED",
        label: "Enable Chat SDK channel",
        description:
          "Start the Chat SDK channel (Telegram and more) for the adapters configured in CHAT_SDK_ADAPTERS.",
        help: "A change applies within a few seconds.",
        kind: "boolean",
        defaultValue: "false",
        restartRequired: false,
        docsUrl: `${DOCS}integrations/chat-sdk`,
      },
      {
        key: "CHAT_SDK_BUFFER_MS",
        label: "Chat SDK buffer window",
        description:
          "How long the Chat SDK channel waits for more messages in a thread before it creates one task from them.",
        help: "Start a message with !now to skip the wait.",
        kind: "number",
        unit: "ms",
        defaultValue: "10000",
        placeholder: "10000",
        docsUrl: `${DOCS}integrations/chat-sdk`,
      },
      {
        key: "CHAT_SDK_OWNER_WINDOW_MIN",
        label: "Chat SDK owner window",
        description:
          "Telegram groups only: how long after a chat task ends the group still routes follow-ups to the same agent, and the requester's plain messages still count.",
        help: "0 keeps it only while the task is open. DMs and other adapters' threads keep their owner.",
        kind: "number",
        unit: "min",
        defaultValue: "15",
        placeholder: "15",
        docsUrl: `${DOCS}integrations/chat-sdk`,
      },
      {
        key: "CHAT_SDK_TELEGRAM_TASK_TAG_ENABLED",
        label: "Show Telegram task tag",
        description:
          "Start every Telegram answer with the task tag: the short task id and the agent name.",
        help: "Off posts answers and live drafts without it; a failed or cancelled task keeps its status line.",
        kind: "boolean",
        defaultValue: "true",
        docsUrl: `${DOCS}integrations/chat-sdk#telegram-answer-settings`,
      },
      {
        key: "CHAT_SDK_TELEGRAM_DM_THREAD_REPLY_ENABLED",
        label: "Quote the ask in Telegram DM topics",
        description:
          "In a topic of a private chat with the bot, answers reply to the ask, so Telegram quotes it.",
        help: "Off posts a plain message there. Groups and DMs without topics always quote the ask.",
        kind: "boolean",
        defaultValue: "true",
        docsUrl: `${DOCS}integrations/chat-sdk#telegram-answer-settings`,
      },
      {
        key: "CHAT_SDK_TELEGRAM_FOLD_CHARS",
        label: "Telegram fold threshold",
        description:
          "A Telegram answer longer than this many characters goes into a collapsed block.",
        help: "0 never folds. 0 to 100000.",
        kind: "number",
        defaultValue: "1000",
        placeholder: "1000",
        docsUrl: `${DOCS}integrations/chat-sdk#telegram-answer-settings`,
      },
      {
        key: "CHAT_SDK_TELEGRAM_REACTION_ACCEPTED",
        emptyDisablesIcon: true,
        label: "Telegram accepted reaction",
        description:
          "Emoji the bot sets on the user's message when the bot takes a message from a mention, DM or reply.",
        help: "One emoji from the Telegram Bot API ReactionTypeEmoji list; it has no ✅ or ❌.",
        kind: "string",
        defaultValue: "👀",
        placeholder: "e.g. 👀",
        docsUrl: `${DOCS}integrations/chat-sdk#telegram-reactions`,
      },
      {
        key: "CHAT_SDK_TELEGRAM_REACTION_BUFFERED",
        emptyDisablesIcon: true,
        label: "Telegram buffered reaction",
        description:
          "Emoji the bot sets on the user's message when a message joins a batch that is still waiting.",
        help: "One emoji from the Telegram Bot API ReactionTypeEmoji list; it has no ✅ or ❌.",
        kind: "string",
        defaultValue: "👀",
        placeholder: "e.g. 👀",
        docsUrl: `${DOCS}integrations/chat-sdk#telegram-reactions`,
      },
      {
        key: "CHAT_SDK_TELEGRAM_REACTION_NOW",
        emptyDisablesIcon: true,
        label: "Telegram instant-flush reaction",
        description:
          "Emoji the bot sets on the user's message when a !now message flushes the buffer.",
        help: "One emoji from the Telegram Bot API ReactionTypeEmoji list; it has no ✅ or ❌.",
        kind: "string",
        defaultValue: "⚡",
        placeholder: "e.g. ⚡",
        docsUrl: `${DOCS}integrations/chat-sdk#telegram-reactions`,
      },
      {
        key: "CHAT_SDK_TELEGRAM_REACTION_STEERED",
        emptyDisablesIcon: true,
        label: "Telegram steering reaction",
        description:
          "Emoji the bot sets on the user's message when a message is accepted as steering for a running task.",
        help: "One emoji from the Telegram Bot API ReactionTypeEmoji list; it has no ✅ or ❌.",
        kind: "string",
        defaultValue: "✍",
        placeholder: "e.g. ✍",
        docsUrl: `${DOCS}integrations/chat-sdk#telegram-reactions`,
      },
      {
        key: "CHAT_SDK_TELEGRAM_REACTION_COMPLETED",
        emptyDisablesIcon: true,
        label: "Telegram completed reaction",
        description:
          "Emoji the bot sets on the user's message when the answer posts for a completed task.",
        help: "Empty clears the reaction instead. One emoji from the Telegram Bot API ReactionTypeEmoji list; it has no ✅ or ❌.",
        kind: "string",
        defaultValue: "👍",
        placeholder: "e.g. 👍",
        docsUrl: `${DOCS}integrations/chat-sdk#telegram-reactions`,
      },
      {
        key: "CHAT_SDK_TELEGRAM_REACTION_FAILED",
        emptyDisablesIcon: true,
        label: "Telegram failed reaction",
        description:
          "Emoji the bot sets on the user's message when the answer posts for a failed or cancelled task.",
        help: "Empty clears the reaction instead. One emoji from the Telegram Bot API ReactionTypeEmoji list; it has no ✅ or ❌.",
        kind: "string",
        defaultValue: "👎",
        placeholder: "e.g. 👎",
        docsUrl: `${DOCS}integrations/chat-sdk#telegram-reactions`,
      },
      {
        key: "TELEGRAM_NATIVE_STREAMING_ENABLED",
        label: "Telegram live drafts",
        description:
          "Show a running task's latest progress line (its store-progress updates and tool activity) as a live draft in Telegram private chats.",
        help: "The final answer posts as before and replaces the draft.",
        kind: "boolean",
        defaultValue: "false",
        restartRequired: false,
        docsUrl: `${DOCS}integrations/chat-sdk`,
      },
      {
        key: "ADDITIVE_SLACK",
        label: "Additive Slack mode",
        description:
          "Batch consecutive messages in a Slack thread into a single task update instead of one per message.",
        help: "On by default.",
        kind: "boolean",
        defaultValue: "true",
        docsUrl: `${DOCS}integrations/slack`,
      },
      {
        key: "SLACK_ALERTS_CHANNEL",
        label: "Slack alerts channel",
        description: "Channel operational alerts are posted to.",
        help: "Accepts a channel ID or name; leave unset to disable alerting.",
        kind: "string",
        placeholder: "e.g. C0123456789",
        docsUrl: `${DOCS}integrations/slack`,
      },
      {
        key: "SLACK_THREAD_FOLLOWUP_REQUIRE_MENTION",
        label: "Require mention for follow-ups",
        description: "Only treat a Slack thread reply as a follow-up when the bot is @-mentioned.",
        help: "Off means every reply in the thread is picked up.",
        kind: "boolean",
        defaultValue: "false",
        docsUrl: `${DOCS}integrations/slack`,
      },
      {
        key: "SLACK_THREAD_WAKE_ON_ANY_MESSAGE",
        label: "Wake on replies to other users",
        description:
          "Treat a Slack thread reply as a follow-up even when it @-mentions another user and not the bot.",
        help: "Off means a reply like `@Alice wdyt?` is ignored.",
        kind: "boolean",
        defaultValue: "false",
        docsUrl: `${DOCS}integrations/slack`,
      },
      {
        key: "SLACK_LEAVE_THREAD_DISABLE",
        label: "Disable leaving Slack threads",
        description: "Remove the `slack-leave-thread` tool from new agent sessions.",
        help: "Sessions that already list it get an error when they call it.",
        kind: "boolean",
        defaultValue: "false",
        docsUrl: `${DOCS}integrations/slack#leaving-a-thread`,
      },
      {
        key: "SLACK_SESSION_MIRROR",
        label: "Mirror Sessions follow-ups to Slack",
        description:
          "Copy a follow-up a person sends from Sessions into the session's Slack thread. `both` posts the message (with the person's name and avatar) and the reply card, `reply` only the reply card, `off` neither.",
        help: "Slack Connect channels are always skipped.",
        kind: "enum",
        options: ["off", "reply", "both"],
        defaultValue: "both",
        docsUrl: `${DOCS}ui/configuration#slack-session-mirror`,
      },
      {
        key: "SLACK_BLOCK_EXTERNAL_CHANNELS",
        label: "Block external Slack channels",
        description:
          "Stop the bot in Slack Connect channels shared with another organization. The swarm ignores messages there, refuses to post or read there, and leaves the channel on join or share. Leaving needs the `channels:manage` and `groups:write` bot scopes.",
        kind: "boolean",
        defaultValue: "false",
        docsUrl: `${DOCS}integrations/slack`,
      },
      {
        key: "SLACK_STOP_BUTTON_ENABLED",
        label: "Slack Stop button",
        description:
          "Let people stop a running ask with Slack's native Stop button in the thread's Working… line.",
        help: "Stop cancels the thread's open tasks and the tasks they delegated. On by default. The button appears only once the Slack app also subscribes to the `agent_session_stopped` bot event.",
        kind: "boolean",
        defaultValue: "true",
        docsUrl: `${DOCS}integrations/slack#stop-button`,
      },
      {
        key: "SLACK_FEEDBACK_BUTTONS",
        label: "Slack answer feedback",
        description: "Put Slack's native 👍/👎 buttons under each final outcome card.",
        help: "A click stores the vote, with the task's agent, profile and model, in the `slack-feedback` KV namespace. A person's later click on the same answer replaces their vote. On by default.",
        kind: "boolean",
        defaultValue: "true",
        docsUrl: `${DOCS}integrations/slack#answer-feedback`,
      },
      {
        key: "SLACK_WORKFLOW_BOT_IDS",
        label: "Bots that start Slack workflows",
        description: "Comma-separated `CHANNEL_ID:BOT_ID` pairs.",
        help: "A post from a listed bot in its listed channel starts `slack.message` workflows, and never creates an agent task. Unset drops every bot message. The swarm's own bot is always ignored.",
        kind: "string",
        placeholder: "e.g. C0123ABCD:B0123ABCD",
        docsUrl: `${DOCS}integrations/slack#bot-messages-and-workflows`,
      },
      {
        key: "LINEAR_ALLOWED_STATES",
        label: "Linear pickup states",
        description: "Comma-separated Linear workflow state types eligible for swarm pickup.",
        help: "Leave unset for the default `unstarted,started,completed,canceled` — which excludes `triage` and `backlog`.",
        kind: "multiselect",
        options: ["triage", "backlog", "unstarted", "started", "completed", "canceled"],
        defaultValue: "unstarted,started,completed,canceled",
        placeholder: "unstarted,started,completed,canceled",
        docsUrl: `${DOCS}integrations/linear`,
      },
      {
        key: "LINEAR_SWARM_READY_LABEL",
        label: "Linear swarm-ready label",
        description:
          "Label that bypasses the workflow-state gate, so a labeled issue creates a task in any state.",
        help: "Defaults to `swarm-ready`.",
        kind: "string",
        defaultValue: "swarm-ready",
        placeholder: "e.g. swarm-ready",
        docsUrl: `${DOCS}integrations/linear`,
      },
      {
        key: "AGENT_FS_REQUEST_TIMEOUT_MS",
        label: "agent-fs request timeout",
        description:
          "Deadline in milliseconds for each agent-fs data-plane request (upload, delete, list).",
        help: "Uploads get extra time proportional to size. A stalled provider fails the attachment with 504 after this long.",
        kind: "number",
        unit: "ms",
        defaultValue: "20000",
        placeholder: "20000",
        docsUrl: `${DOCS}ui/configuration`,
      },
      {
        key: "COMB_ENABLED",
        label: "Files",
        description: "Show the agent-fs review space in the dashboard.",
        help: "Needs agent-fs (AGENT_FS_API_URL). Unset, it is on when browsers can reach agent-fs: through AGENT_FS_PUBLIC_URL, or the API's /agentfs proxy (AGENT_FS_PROXY). Save off to turn it off.",
        kind: "boolean",
        defaultValue: "true",
        docsUrl: `${DOCS}ui/comb`,
      },
      {
        key: "AGENT_FS_LINK_TARGET",
        label: "File link target",
        description: "Where agents and task attachments link people for files.",
        help: "Unset: the dashboard when APP_URL is set and Files is not turned off, else the agent-fs live app. dashboard opens Files at APP_URL (links also need Files on). live always opens the agent-fs live app.",
        kind: "enum",
        options: ["live", "dashboard"],
        docsUrl: `${DOCS}ui/comb#links-to-agent-fs-files`,
      },
      {
        key: "AGENT_FS_PUBLIC_URL",
        label: "agent-fs public URL",
        description: "agent-fs URL that browsers use. Defaults to AGENT_FS_API_URL.",
        help: "Set it when the API reaches agent-fs on an internal hostname.",
        kind: "string",
        placeholder: "https://agent-fs.example.com",
        docsUrl: `${DOCS}ui/comb#turn-on-comb`,
      },
      {
        key: "AGENT_FS_PROXY",
        label: "Serve agent-fs through the API",
        description: "Serve agent-fs through the swarm API at /agentfs.",
        help: "Defaults on when AGENT_FS_API_URL is set. Files then uses <public API URL>/agentfs.",
        kind: "boolean",
        defaultValue: "true",
        docsUrl: `${DOCS}guides/agent-fs-co-deployment`,
      },
    ],
  },
  {
    id: "security",
    title: "Security & access",
    description: "Role-based access control, audit logging, budget admission, and telemetry.",
    entries: [
      {
        key: "RESTRICT_WORKER_WRITES",
        label: "Restrict worker writes",
        description:
          "When on, non-lead workers cannot create, change or delete workflows or schedules, index memory for another agent, or change skills they do not own. They can still trigger workflows, run schedules and manage their own deferrals. Leads, the operator and users keep their existing permissions.",
        kind: "boolean",
        defaultValue: "false",
        docsUrl: `${DOCS}ui/configuration#restrict-worker-writes`,
      },
      {
        key: "RUNTIME_TOKEN_TTL_HOURS",
        label: "Runtime token lifetime",
        description:
          "Lifetime for new runtime tokens. Task tokens cannot outlive their runtime token.",
        kind: "number",
        unit: "h",
        defaultValue: "168",
        docsUrl: `${DOCS}ui/configuration#runtime-tokens`,
      },
      {
        key: "RUNTIME_CONTROLLER_TOKEN_TTL_DAYS",
        label: "Controller token lifetime",
        description:
          "Lifetime for new remote controller tokens. Minting revokes the previous token.",
        kind: "number",
        unit: "days",
        defaultValue: "90",
        docsUrl: `${DOCS}ui/configuration#remote-controllers`,
      },
      {
        key: "COMPANY_EMAIL_DOMAINS",
        label: "Company email domains",
        description:
          "Comma-separated email domains of your company. Slack thread participants with one of these emails count as internal and get a member user row; other people are external and untrusted. Unset falls back to SLACK_ALLOWED_EMAIL_DOMAINS; with both unset no users are auto-created.",
        kind: "string",
        defaultValue: "",
        docsUrl: `${DOCS}ui/configuration#company-email-domains`,
      },
      {
        key: "RBAC_DEFAULT_ROLE",
        label: "Default role for new users",
        description:
          "Main role for users created outside invites. The saved value takes precedence over the deployment environment. The fallback is requester (the first active user still gets admin).",
        kind: "string",
        defaultValue: "requester",
        appliesOnSave: true,
        docsUrl: `${DOCS}ui/configuration#default-role-for-new-users`,
      },
      {
        key: "RBAC_ENABLED",
        label: "Enable RBAC",
        description:
          "Enforce role-based access control on the API and MCP surfaces. Off means every authenticated caller is granted all permissions.",
        kind: "boolean",
        defaultValue: "true",
      },
      {
        key: "RBAC_AUDIT_DISABLED",
        label: "Disable RBAC audit log",
        description: "Stop writing RBAC decisions to the audit log.",
        help: "Useful for high-volume deployments where the log is noise.",
        kind: "boolean",
        defaultValue: "false",
      },
      {
        key: "RBAC_AUDIT_RETENTION_DAYS",
        label: "Audit retention",
        description: "How long RBAC audit log entries are kept before being pruned.",
        kind: "number",
        unit: "days",
        defaultValue: "30",
        placeholder: "30",
      },
      {
        key: "BOOT_SCRUB_MODE",
        label: "Secret redaction of stored rows",
        description:
          "When a release adds secret-redaction rules, backfill re-scrubs stored rows in the background, paced by load and resumable across restarts. forward-only applies the rules to new writes only and leaves stored rows alone; switching back to backfill sweeps what was skipped. Stopping a running backfill takes effect at once; starting one takes effect after a restart.",
        kind: "enum",
        options: ["backfill", "forward-only"],
        defaultValue: "backfill",
        restartRequired: true,
      },
      {
        key: "MCP_OAUTH_ALLOW_PRIVATE_HOSTS",
        label: "Allow private hosts in MCP OAuth",
        description:
          "Let MCP OAuth flows target private-network hosts, overriding the SSRF guard. Enable only for trusted local development.",
        kind: "boolean",
        defaultValue: "false",
      },
      {
        key: "MCP_USER_EVENTS_ALLOW_PRIVATE_CALLBACKS",
        label: "Allow private MCP Events callbacks",
        description:
          "Let /mcp-user event subscriptions deliver to http:// and private-network callback URLs, overriding the SSRF guard. Enable only for trusted local development and tests.",
        kind: "boolean",
        defaultValue: "false",
        docsUrl: `${DOCS}guides/mcp-events`,
      },
      {
        key: "BUDGET_ADMISSION_DISABLED",
        label: "Disable budget admission",
        description:
          "Skip budget admission control so tasks are admitted even when their budget is exhausted.",
        kind: "boolean",
        defaultValue: "false",
      },
      {
        key: "EXTENSION_ALLOW_INLINE_INSTALL",
        label: "Allow inline extension install",
        description:
          "Let lead agents, the operator, and dashboard users install an extension from a manifest and files sent in the request instead of the predefined catalog. Workers stay catalog-only. An enabled extension runs as trusted code in the API process, so leave this off unless you accept that. New installs arrive disabled and still need an explicit enable.",
        kind: "boolean",
        defaultValue: "false",
        docsUrl: `${DOCS}guides/extensions`,
      },
      {
        key: "EXTENSION_REGISTRY_URL",
        label: "Extension registry URL",
        description:
          "The remote registry that the marketplace lists extensions from. Only an admin can install one, and only an admin can change this URL: an installed extension runs as trusted code in the API process. Leave blank to turn the registry off.",
        kind: "string",
        defaultValue: "https://registry.agent-swarm.dev",
        docsUrl: `${DOCS}guides/extensions#remote-registry`,
      },
      {
        key: "CORS_ALLOWED_ORIGINS",
        label: "Credentialed CORS allowlist",
        description:
          "Comma-separated exact origins or wildcard patterns such as https://*.agent-swarm.dev. Wildcards match one or more subdomain labels, never the apex; hosts ignore case, schemes and ports must match exactly. Bare * and https://* are ignored. Unset or blank uses the hosted/dev defaults shown below. Custom values replace defaults. The deployment-only CORS_ALLOW_ANY_ORIGIN environment variable overrides this list when enabled.",
        kind: "string",
        defaultValue:
          "https://*.agent-swarm.dev,https://*.agent-swarm.cloud,http://localhost:5274,http://127.0.0.1:5274,http://[::1]:5274,https://ui.swarm.localhost:1355",
        placeholder: "https://app.example.com,https://dashboard.example.com",
        docsUrl:
          "https://github.com/desplega-ai/agent-swarm/blob/main/DEPLOYMENT.md#built-in-api-cors",
      },
      {
        key: "PAGES_FRAME_ANCESTORS",
        label: "Public page embed origins",
        description:
          "Extra origins allowed to iframe public pages (/p/:id), for example a blog embedding a chart. Comma or space separated CSP host-sources; invalid entries are dropped with a warning. Authed and password pages ignore this list.",
        kind: "string",
        defaultValue: "",
        placeholder: "https://www.example.com https://example.com",
        docsUrl: `${DOCS}ui`,
      },
    ],
  },
  {
    id: "workflows",
    title: "Workflows & scheduler",
    description: "Execution limits for workflows, extensions, and the scheduler loop.",
    entries: [
      {
        key: "WORKFLOW_MAX_ITERATIONS",
        label: "Max iterations per run",
        description:
          "Hard ceiling on loop iterations in a single workflow run before it is failed as runaway.",
        kind: "number",
        defaultValue: "100",
        placeholder: "100",
      },
      {
        key: "WORKFLOW_MAX_STEPS_PER_RUN",
        label: "Max steps per run",
        description: "Hard ceiling on the number of node executions in a single workflow run.",
        kind: "number",
        defaultValue: "500",
        placeholder: "500",
      },
      {
        key: "WORKFLOW_INPUT_ENV_ALLOWLIST",
        label: "Workflow env allowlist",
        description:
          "Comma-separated API server env vars that workflow inputs and webhook HMAC secrets can reference. This does not limit script nodes. Unset means no limit; an explicitly empty or blank list blocks all env references in those fields. Config changes require a user token or dashboard user session, with admin access when RBAC is on. Agents (including the lead) and the shared key cannot change it directly. A stored value overrides the deployment env.",
        kind: "string",
        placeholder: "MCP_BASE_URL,GITLAB_URL",
        docsUrl: `${DOCS}ui/configuration#workflow-env-allowlist`,
      },
      {
        key: "SCHEDULER_INTERVAL_MS",
        label: "Scheduler tick",
        description: "How often the scheduler wakes up to evaluate due schedules.",
        kind: "number",
        unit: "ms",
        defaultValue: "10000",
        placeholder: "10000",
        restartRequired: true,
      },
      {
        key: "OPENAI_DECISIONS_BASE_URL",
        label: "OpenAI Decisions base URL",
        description:
          "Versioned API base for OpenAI Decisions requests from workflows and extensions.",
        kind: "string",
        defaultValue: "https://api.openai.com/v1",
        placeholder: "https://gateway.example.com/v1",
        docsUrl: `${DOCS}concepts/workflows`,
      },
      {
        key: "SYSTEM_ONE_DEFAULT_PROVIDER",
        label: "Default SystemOne provider",
        description:
          "Decision host for a system-one-decision node or system-one-decide call that names no provider: typesafe or openrouter (Jev), cloudflare (Clef), laya, or openai.",
        help: "A node that names its provider keeps it. Each host needs its own credential on the Secrets page; cloudflare also needs CLOUDFLARE_ACCOUNT_ID. Applies to the next decision, with no workflow edit.",
        kind: "enum",
        options: ["typesafe", "openrouter", "cloudflare", "laya", "openai"],
        defaultValue: "typesafe",
        docsUrl: `${DOCS}concepts/workflows`,
      },
      {
        key: "SYSTEM_ONE_EXTRACT_DEFAULT_PROVIDER",
        label: "Default SystemOne extraction provider",
        description:
          "Extraction host for a system-one-extraction node that names no provider. cloudflare serves Clairic and needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID.",
        help: "A node that names its provider keeps it. Applies to the next extraction.",
        kind: "enum",
        options: ["cloudflare"],
        defaultValue: "cloudflare",
        docsUrl: `${DOCS}concepts/workflows`,
      },
      {
        key: "FOLLOW_UP_GATE_MODE",
        label: "Follow-up gate mode",
        description:
          "off runs nothing. shadow runs the verifier script on each completed run of a gated schedule after its Lead follow-up is created, and logs whether the follow-up could have been skipped.",
        help: "Shadow never skips or delays a follow-up. enforce keeps shadow for the gated schedules and skips the follow-up of an enforced schedule's run when the verifier says it can.",
        kind: "enum",
        options: ["off", "shadow", "enforce"],
        defaultValue: "off",
        docsUrl: `${DOCS}ui/configuration#follow-up-gate`,
      },
      {
        key: "FOLLOW_UP_GATE_SCHEDULE_IDS",
        label: "Follow-up gate schedules",
        description:
          "Comma-separated schedule ids whose runs the follow-up gate evaluates. Empty evaluates nothing. Leave off any schedule whose follow-up does required work.",
        kind: "string",
        defaultValue: "",
        docsUrl: `${DOCS}ui/configuration#follow-up-gate`,
      },
      {
        key: "FOLLOW_UP_GATE_ENFORCE_SCHEDULE_IDS",
        label: "Follow-up gate enforced schedules",
        description: "Comma-separated schedule ids whose follow-ups enforce mode may skip.",
        help: "Each completed run waits for the verifier: would_skip skips the follow-up; any other result, an error or a timeout creates it. Failed runs always get one. Ignored unless the mode is enforce.",
        kind: "string",
        defaultValue: "",
        docsUrl: `${DOCS}ui/configuration#follow-up-gate`,
      },
      {
        key: "FOLLOW_UP_GATE_VERIFIER_SCRIPT",
        label: "Follow-up gate verifier",
        description: "Name of a global script run as the Lead with { taskId }.",
        help: "It returns { ok: true | false | null, controls: { ok }, check?, detail?, unverified? }. Empty in shadow mode logs an error row for each gated run.",
        kind: "string",
        defaultValue: "",
        docsUrl: `${DOCS}ui/configuration#follow-up-gate`,
      },
      {
        key: "SCRIPT_EXECUTOR",
        label: "Script executor",
        description:
          "Executor for server-side scripts. Native runs scripts in Bun subprocesses; QuickJS uses a smaller JavaScript sandbox.",
        help: "Applies to new runs after config reload.",
        kind: "enum",
        options: ["native", "quickjs"],
        defaultValue: "native",
        docsUrl: `${DOCS}ui/configuration#script-executor`,
      },
      {
        key: "SCRIPT_EGRESS_ALLOW_PRIVATE",
        label: "Allow private egress from QuickJS scripts",
        description:
          "When off, QuickJS scripts cannot fetch loopback, private, link-local, CGNAT or cloud-metadata addresses, checked after DNS and on every redirect. The native executor does not enforce this yet.",
        kind: "boolean",
        defaultValue: "false",
        docsUrl: `${DOCS}guides/scripts-runtime#egress-policy`,
      },
      {
        key: "SCRIPT_EGRESS_ALLOWLIST",
        label: "QuickJS egress allowlist",
        description:
          "Comma-separated host[:port] patterns (a leading *. matches subdomains). When set, QuickJS scripts can fetch only these hosts, public or private. Empty means any public host. The native executor does not enforce this yet.",
        kind: "string",
        defaultValue: "",
        placeholder: "api.example.com, *.internal.example:8443",
        docsUrl: `${DOCS}guides/scripts-runtime#egress-policy`,
      },
      {
        key: "SCRIPT_QUICKJS_POOL_SIZE",
        label: "QuickJS worker pool size",
        description:
          "Maximum QuickJS worker threads (1–32). More workers allow more concurrent runs and use more memory. Restart the API after changing this setting.",
        kind: "number",
        defaultValue: "4",
        placeholder: "4",
        restartRequired: true,
        docsUrl: `${DOCS}ui/configuration#script-executor`,
      },
      {
        key: "SCRIPT_RUN_CONCURRENCY_CAP",
        label: "Script run concurrency cap",
        description: "Maximum number of script runs executing at once.",
        help: "Leave unset for the default cap of 10.",
        kind: "number",
        defaultValue: "10",
        placeholder: "10",
      },
      {
        key: "SCRIPT_RUN_USER_ALLOWLIST",
        label: "User durable script allowlist",
        description:
          "Comma-separated global script names a user token may launch as durable runs. Each run executes as the script's owning agent. Empty means a user token launches none; agents are unaffected.",
        kind: "string",
        defaultValue: "",
        placeholder: "obs-lite-alert-intake",
        docsUrl: `${DOCS}ui/configuration#user-durable-script-allowlist`,
      },
      {
        key: "SEED_AUTOMATIONS_ENABLED",
        label: "Auto-enable zero-config seeded automations",
        description:
          "Let seeded workflows and schedules that need no integration or param arrive already enabled at boot, instead of disabled-but-inventoried.",
        help: "A template that recommends staying off, or needs an integration or param this install doesn't have, is unaffected.",
        kind: "boolean",
        defaultValue: "true",
        restartRequired: true,
        docsUrl: `${DOCS}ui/configuration`,
      },
      {
        key: "SEED_SCRIPTS_ENABLED",
        label: "Seed built-in scripts",
        description: "Create the bundled script catalog at boot and via the seed CLI.",
        help: "Turn off for installs whose scripts are managed entirely by an external pipeline. Existing seeded scripts are never retired by this switch.",
        kind: "boolean",
        defaultValue: "true",
        restartRequired: true,
        docsUrl: `${DOCS}ui/configuration#seed-suppression`,
      },
      {
        key: "SEED_SKILLS_ENABLED",
        label: "Seed built-in skills",
        description: "Create the bundled skill catalog at boot and via the seed CLI.",
        help: "Turn off for installs whose skills are managed entirely by an external pipeline. Existing seeded skills are never retired by this switch.",
        kind: "boolean",
        defaultValue: "true",
        restartRequired: true,
        docsUrl: `${DOCS}ui/configuration#seed-suppression`,
      },
      {
        key: "SEED_WORKFLOWS_ENABLED",
        label: "Seed built-in workflows",
        description: "Create the bundled workflow catalog at boot and via the seed CLI.",
        help: "Turn off for installs whose workflows are managed entirely by an external pipeline. Existing seeded workflows are never retired by this switch.",
        kind: "boolean",
        defaultValue: "true",
        restartRequired: true,
        docsUrl: `${DOCS}ui/configuration#seed-suppression`,
      },
      {
        key: "SEED_SCHEDULES_ENABLED",
        label: "Seed built-in schedules",
        description: "Create the bundled schedule catalog at boot and via the seed CLI.",
        help: "Turn off for installs whose schedules are managed entirely by an external pipeline. Existing seeded schedules are never retired by this switch.",
        kind: "boolean",
        defaultValue: "true",
        restartRequired: true,
        docsUrl: `${DOCS}ui/configuration#seed-suppression`,
      },
      {
        key: "EXTENSION_HANDLER_TIMEOUT_MS",
        label: "Extension handler timeout",
        description: "Maximum time for one extension handler before execution continues.",
        kind: "number",
        unit: "ms",
        defaultValue: "5000",
        placeholder: "5000",
      },
      {
        key: "EXTENSION_MAX_CONSECUTIVE_FAILURES",
        label: "Extension failure limit",
        description: "Consecutive handler failures that automatically disable an extension.",
        kind: "number",
        defaultValue: "5",
        placeholder: "5",
      },
    ],
  },
  {
    id: "telemetry",
    title: "Telemetry & observability",
    description:
      "OpenTelemetry export for traces and metrics, plus the anonymized usage telemetry opt-out.",
    entries: [
      {
        key: "OTEL_EXPORTER_OTLP_ENDPOINT",
        label: "OTLP endpoint",
        description: "Collector endpoint traces and metrics are exported to.",
        help: "Leave unset to disable OTLP export.",
        kind: "string",
        placeholder: "http://localhost:4318",
        restartRequired: true,
        docsUrl: `${DOCS}guides/observability-opentelemetry`,
      },
      {
        key: "OTEL_SERVICE_NAME",
        label: "Service name",
        description:
          "Service name reported to the OTLP collector, used to group spans and metrics.",
        kind: "string",
        defaultValue: "agent-swarm",
        placeholder: "agent-swarm",
        restartRequired: true,
        docsUrl: `${DOCS}guides/observability-opentelemetry`,
      },
      {
        key: "OTEL_TRACE_POLL",
        label: "Trace poll loop",
        description:
          "Include the worker poll-loop spans in tracing. High volume — enable only while debugging polling.",
        kind: "boolean",
        defaultValue: "false",
        docsUrl: `${DOCS}guides/observability-opentelemetry`,
      },
      {
        key: "OTEL_TRACE_DB_STATEMENTS",
        label: "Trace database statements",
        description:
          "Add a span per database statement under its request span, with the statement text and no parameters. High volume. The duration metric is always on.",
        kind: "boolean",
        defaultValue: "false",
        docsUrl: `${DOCS}guides/observability-opentelemetry`,
      },
      {
        key: "OTEL_PG_METRICS",
        label: "Postgres server metrics",
        description:
          "On the Postgres engine, export the server's pg_stat_* gauges (connections, database size, commits, cache hit ratio, deadlocks, oldest query, top tables) once per metric export.",
        help: "Requires the OTLP endpoint. No effect on SQLite.",
        kind: "boolean",
        defaultValue: "true",
        restartRequired: true,
        docsUrl: `${DOCS}guides/observability-opentelemetry`,
      },
      {
        key: "OTEL_SWARM_METRICS",
        label: "Swarm state metrics",
        description:
          "Export swarm state gauges (failed tasks in the last hour, pending and overdue approvals, claimable queue size and age) once per metric export, on any engine.",
        help: "Requires the OTLP endpoint.",
        kind: "boolean",
        defaultValue: "true",
        restartRequired: true,
        docsUrl: `${DOCS}guides/observability-opentelemetry`,
      },
      {
        key: "OTEL_EXPORT_API_LOGS",
        label: "Export API logs",
        description:
          "Also send the API server's console output to the OTLP endpoint as log records, scrubbed of secrets.",
        help: "Requires the OTLP endpoint.",
        kind: "boolean",
        defaultValue: "false",
        restartRequired: true,
        docsUrl: `${DOCS}guides/observability-opentelemetry`,
      },
      {
        key: "EVENT_LOOP_STALL_WARN_MS",
        label: "Event-loop stall warning",
        description:
          "Log one [event-loop] stall line when a single macrotask blocks the API event loop for at least this long.",
        help: "The line names the entry point (HTTP route, MCP tool, timer) and its slowest database statements. Applies without a restart.",
        kind: "number",
        unit: "ms",
        defaultValue: "1000",
        placeholder: "1000",
      },
      {
        key: "ANONYMIZED_TELEMETRY",
        label: "Anonymized telemetry",
        description:
          "Send anonymized usage telemetry to help improve Agent Swarm. Set to false to opt out. Turning it on applies without a restart.",
        kind: "boolean",
        defaultValue: "true",
      },
      {
        key: "IMPROVEMENTS_ENABLED",
        label: "Improvements",
        description:
          "Let people and agents draft product improvements for the Agent Swarm team. Agents can only draft; nothing is sent until a person approves it. Only the text, the approver's email (required) and the install id are sent. Drafts wait for approval in the lightbulb popover in the header. Set to false to turn drafting and sending off.",
        kind: "boolean",
        defaultValue: "true",
        docsUrl: `${DOCS}ui/configuration#improvements`,
      },
    ],
  },
  {
    id: "branding",
    title: "Branding & URLs",
    description:
      "Organization identity shown across the dashboard, the public status page, and outbound links.",
    entries: [
      {
        key: "SWARM_ORG_NAME",
        label: "Organization name",
        description: "Name shown in the dashboard header, the status page, and outbound messages.",
        help: "Required for the public ranking, which shows it as your listing's name.",
        kind: "string",
        defaultValue: "Swarm",
        placeholder: "Swarm",
        docsUrl: `${DOCS}guides/personalization`,
      },
      {
        key: "SWARM_ORG_WEBSITE",
        label: "Company website",
        description:
          "Your company's website, stored as a bare hostname such as example.com. When the logo below is empty, the dashboard uses this site's logo. Sent with telemetry as org_website when telemetry is on. Required for the public ranking; changing it leaves the ranking until you click Get ranked again.",
        kind: "string",
        placeholder: "example.com",
        docsUrl: `${DOCS}reference/telemetry`,
      },
      {
        key: "SWARM_ORG_TEAM_SIZE",
        label: "Company team size",
        description: "Company team size used to select peers for the fleet benchmark.",
        kind: "enum",
        options: ["1", "2-10", "11-50", "51+"],
        defaultValue: "",
        docsUrl: `${DOCS}ui/configuration#company-profile`,
      },
      {
        key: "SWARM_ORG_USE_CASE",
        label: "Primary use case",
        description: "Primary use case used to select peers for the fleet benchmark.",
        kind: "enum",
        options: [
          "features",
          "bugs",
          "review",
          "ops",
          "docs",
          "data",
          "content",
          "research",
          "seo",
          "admin",
        ],
        defaultValue: "",
        docsUrl: `${DOCS}ui/configuration#company-profile`,
      },
      {
        key: "SWARM_ORG_ACQUISITION_SOURCE",
        label: "How you heard about us",
        description: "How your company discovered Agent Swarm.",
        help: "Leave empty if unknown.",
        kind: "enum",
        options: [
          "search",
          "github",
          "social",
          "colleague",
          "newsletter",
          "event",
          "ai_assistant",
          "hacker_news",
          "other",
        ],
        defaultValue: "",
        docsUrl: `${DOCS}ui/configuration#company-profile`,
      },
      {
        key: "SWARM_ORG_ACQUISITION_ASSISTANT",
        label: "How you heard about us: which AI assistant",
        description: 'Which AI assistant, when the answer above is "ai_assistant".',
        kind: "enum",
        options: ["chatgpt", "claude", "claude_code", "gemini", "grok", "perplexity", "other"],
        defaultValue: "",
        docsUrl: `${DOCS}ui/configuration#company-profile`,
      },
      {
        key: "SWARM_ORG_ACQUISITION_DETAIL",
        label: "How you heard about us: details",
        description:
          'Where you heard about Agent Swarm when the answer above is "other" (at most 120 characters), or what you asked the AI assistant when it is "ai_assistant" (at most 200). Setup, the Home card and the feedback popup send it with the answer to the Agent Swarm team\'s feedback channel, even with telemetry off. Telemetry never gets it.',
        kind: "string",
        docsUrl: `${DOCS}ui/configuration#company-profile`,
      },
      {
        key: "SWARM_BRAND_COLOR",
        label: "Brand accent color",
        description:
          "Accent color used for branded surfaces. Hex notation, including the leading hash.",
        kind: "color",
        placeholder: "#RRGGBB",
        docsUrl: `${DOCS}guides/personalization`,
      },
      {
        key: "SWARM_ORG_LOGO_URL",
        label: "Organization logo URL",
        description: "Publicly reachable URL of the logo shown alongside the organization name.",
        help: "Filled from the company website when empty; a URL you set here is never replaced.",
        kind: "string",
        placeholder: "https://example.com/logo.svg",
        preview: "image",
        docsUrl: `${DOCS}guides/personalization`,
      },
      {
        key: "APP_URL",
        label: "Dashboard URL",
        description:
          "Public URL of this dashboard, or a comma-separated list where the first entry wins.",
        help: "Used for deep links in Slack, email, and other outbound messages. With APP_URL set, agents link files to Files in the dashboard by default. A saved value reaches running workers at their next poll.",
        kind: "string",
        placeholder: "https://swarm.example.com",
        docsUrl: `${DOCS}ui/comb#links-to-agent-fs-files`,
      },
      {
        key: "DASHBOARD_URL",
        label: "Dashboard URL (deprecated)",
        description:
          "Deprecated alias of APP_URL, read only when APP_URL is unset. Use APP_URL: a saved DASHBOARD_URL does not reach workers.",
        kind: "string",
        placeholder: "https://swarm.example.com",
      },
      {
        key: "SWARM_HIDE_CLOUD_PROMO",
        label: "Hide cloud promotion",
        description: "Suppress cloud upsell messaging in the dashboard.",
        kind: "boolean",
        defaultValue: "false",
        docsUrl: `${DOCS}guides/personalization`,
      },
      {
        key: "TEMPLATE_REGISTRY_URL",
        label: "Template registry URL",
        description: "Endpoint for shareable task and workflow templates.",
        help: "Workers fetch their template once at startup and cache it, so running workers keep the old registry until restarted.",
        kind: "string",
        defaultValue: "https://templates.agent-swarm.dev",
        placeholder: "https://templates.agent-swarm.dev",
        restartRequired: true,
      },
    ],
  },
];

/** Every key in the catalog — used for a single env-presence request. */
export const CONFIGURATION_KEYS: string[] = CONFIGURATION_GROUPS.flatMap((g) =>
  g.entries.map((e) => e.key),
);
