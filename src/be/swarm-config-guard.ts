import { validateChatSdkAdaptersValue } from "../integrations/chat-sdk/schema";
import {
  normalizeTelegramReactionEmoji,
  TELEGRAM_DM_THREAD_REPLY_KEY,
  TELEGRAM_FOLD_CHARS_KEY,
  TELEGRAM_FOLD_CHARS_MAX,
  TELEGRAM_REACTION_CONFIG_KEYS,
  TELEGRAM_TASK_TAG_KEY,
} from "../integrations/chat-sdk/telegram-settings";
import { parseTelemetryRanking, TELEMETRY_RANKING_KEY } from "../ranking/telemetry-ranking";
import { RoleNameSchema } from "../rbac/role-name";
import { validateQuickJSPoolSize } from "../scripts-runtime/executors/quickjs-pool-config";
import { normalizeSlackReactionShortcode } from "../slack/reaction-shortcode";
import { SLACK_WORKFLOW_BOT_IDS_KEY, validateSlackWorkflowBotIds } from "../slack/workflow-bots";
import { ProviderNameSchema } from "../types";
import {
  UI_SPEC_SCRIPT_ACTIONS_KEY,
  validateScriptActionAllowlist,
} from "../ui-spec/script-allowlist";
import { API_DRAIN_MAX_MS_LIMIT } from "../utils/api-drain";
import {
  ACQUISITION_PROMPT_MAX,
  COMPANY_ACQUISITION_SOURCES,
  COMPANY_AI_ASSISTANTS,
  COMPANY_TEAM_SIZES,
  COMPANY_USE_CASES,
  LEGACY_AI_ASSISTANTS,
} from "../utils/company-profile";
import { envExportRestrictedError, isEnvExportRestrictedKey } from "../utils/config-env-export";
import { validateEgressAllowlist } from "../utils/egress-guard";
import { parseEnabledTools } from "../utils/enabled-tools";
import {
  isFollowUpGateScheduleId,
  parseFollowUpGateScheduleIds,
} from "../utils/follow-up-gate-schedule-ids";
import { INTERNAL_LLM_PROVIDER_OPTIONS, kindForModelString } from "../utils/internal-ai/models";
import { CREDENTIAL_SELECTION_STRATEGIES } from "../utils/key-usage";
import { normalizeOrgWebsite } from "../utils/org-website";
import { systemOneEndpointFromBase } from "../utils/system-one-url";
import { parseTaskToolManifest } from "../utils/task-tool-manifest";
import { TEST_MODE_ENV_KEY } from "../utils/test-mode";
import { forgejoOrigin, validForgejoRepo } from "../vcs/forgejo";
import { isTierConfigKey, validateTierConfigValue } from "./model-tier-keys";

/**
 * Guards against storing reserved keys in the swarm_config table.
 *
 * `API_KEY` and `SECRETS_ENCRYPTION_KEY` must live only in the process
 * environment (or a .env file) — persisting them in swarm_config would
 * create a chicken-and-egg problem:
 *   - `API_KEY` controls access to the HTTP API that reads swarm_config.
 *   - `SECRETS_ENCRYPTION_KEY` is required to decrypt secrets stored in
 *     swarm_config, so it cannot itself be stored encrypted there.
 *
 * `CORS_ALLOW_ANY_ORIGIN` is deployment-only: runtime config must not
 * re-enable unrestricted credentialed CORS.
 *
 * Matching is case-insensitive so `api_key`, `Api_Key`, etc. are all
 * rejected at every write path (DB helpers, HTTP routes, MCP tools).
 */
// Lead activation is also deployment-only: leads can write ordinary global config.
// CHAT_SDK_API_URL_OVERRIDES points Chat SDK adapters (and the secrets they carry)
// at another host, so it must never come from a config row.
/**
 * Teams SDK env fallbacks; a config row must not redirect the bot token.
 * `@microsoft/teams.apps` reads these from `process.env`. Operators may still
 * store them (they are not reserved), they just never reach env through
 * `getInjectableGlobalConfigs`.
 */
export const TEAMS_SDK_ENV_KEYS = [
  "SERVICE_URL",
  "TENANT_ID",
  "CLIENT_ID",
  "CLIENT_SECRET",
  "MANAGED_IDENTITY_CLIENT_ID",
  "CLOUD",
] as const;

/** SQL literal list for the `NOT IN (...)` injection denylist in db.ts. */
export function teamsSdkEnvKeysSql(): string {
  return TEAMS_SDK_ENV_KEYS.map((key) => `'${key}'`).join(", ");
}

const RESERVED_KEYS = new Set([
  "API_KEY",
  // getApiKey() reads this name before API_KEY, so it is just as env-only.
  "AGENT_SWARM_API_KEY",
  // Fast polling is a deployment-only switch for disposable e2e stacks.
  TEST_MODE_ENV_KEY,
  "SECRETS_ENCRYPTION_KEY",
  "WEB_AUTH_ORIGIN",
  "WEB_AUTH_BOOTSTRAP_TOKEN",
  "CORS_ALLOW_ANY_ORIGIN",
  "EXTENSION_ALLOW_LEAD_ACTIVATION",
  "CHAT_SDK_API_URL_OVERRIDES",
  // Test knobs that redirect credential or telemetry traffic. Deployment env only: a
  // config writer must not be able to point the Codex device login or the telemetry
  // relay at a host of their choosing.
  "CODEX_OAUTH_DEVICE_BASE_URL",
  "ANTIGRAVITY_OAUTH_BASE_URL",
  "ANTIGRAVITY_OAUTH_CLIENT_ID",
  "ANTIGRAVITY_OAUTH_CLIENT_SECRET",
  "ANTIGRAVITY_OAUTH_REDIRECT_URI",
  "DESPLEGA_TELEMETRY_ENDPOINT",
  "CLOUDFLARE_API_BASE_URL",
  // GitHub host (GHES): the API base receives the PAT, the App JWT and installation
  // tokens, so only the deployment env may redirect it.
  "FORGEJO_ALLOWED_ORIGIN",
  "FORGEJO_GIT_USER",
  "FORGEJO_GIT_REPO",
  "FORGEJO_WEBHOOK_OWNER_ID",
  "FORGEJO_WEBHOOK_ACTOR_ID",
  "GITHUB_URL",
  "GITHUB_API_URL",
  // Linear host (E2E emulator): the API base receives the OAuth client secret and tokens.
  "LINEAR_URL",
  "LINEAR_API_URL",
  // `@cursor/sdk` hosts (Cursor and Grok Build): they receive the sign-in, the minted key
  // and every session's API key.
  "CURSOR_API_BASE_URL",
  "CURSOR_BACKEND_URL",
  "CURSOR_WEBSITE_URL",
  // Picks which App installation workers get tokens for; a config writer must not choose it.
  "GITHUB_APP_INSTALLATION_ID",
  // Owners whose repos get a token for their own installation; same reason.
  "GITHUB_APP_REPO_OWNERS",
  // The worker imports this module path into its own process. Deployment env only.
  "OPENCODE_SDK_PATH",
  // Every script run token goes to this base URL; a config writer must not redirect it.
  "SCRIPT_API_BASE_URL",
  // Storage engine selection and its credentials (Postgres decisions D1, D10):
  // deployment env only, never a config row.
  "DATABASE_URL",
  "DATABASE_QUERY_URL",
  "DATABASE_PASSWORD",
  // Selects the user of workflow script nodes. Deployment env only.
  "WORKFLOW_SCRIPT_DROP_PRIVILEGES",
  // Locates the encryption key file before any config row is read (D2).
  "SWARM_DATA_DIR",
]);

/**
 * Process-control variables that a global config row must never set in the API
 * process env: they change how the runtime, the loader or a shell starts any
 * child the API spawns. Operators may still store them for workers, so they are
 * not reserved; `getInjectableGlobalConfigs` only leaves them out.
 */
const API_PROCESS_CONTROL_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "SHELL",
  "ENV",
  "NODE_ENV",
  "NODE_OPTIONS",
  "NODE_PATH",
  "BUN_OPTIONS",
  "GCONV_PATH",
  "GLIBC_TUNABLES",
  // Names the executable the API runs for its own `claude -p` calls
  // (`defaultSpawnClaudeCli`). Workers read it from their config overlay.
  "CLAUDE_BINARY",
  // Names the executable the API runs for interactive `agy acp --login`.
  "AGY_BINARY",
  "ANTIGRAVITY_BINARY",
]);
const API_PROCESS_CONTROL_ENV_PREFIXES = ["LD_", "DYLD_", "BASH_", "BUN_INSPECT"];

export function isApiProcessControlEnvKey(key: string): boolean {
  const name = key.toUpperCase();
  return (
    API_PROCESS_CONTROL_ENV_KEYS.has(name) ||
    API_PROCESS_CONTROL_ENV_PREFIXES.some((prefix) => name.startsWith(prefix))
  );
}

/** A key that cannot be an environment variable name: `=`, NUL, CR or LF. */
export function invalidConfigKeyError(key: string): string | null {
  return ["=", "\0", "\r", "\n"].some((char) => key.includes(char))
    ? `Invalid config key '${JSON.stringify(key).slice(1, -1)}' (must not contain '=', NUL, CR or LF)`
    : null;
}

// Config keys the API server owns for its own use and must NEVER hand out over
// HTTP or to a script — workers/entrypoints read config to build their env, and
// the agent-fs bootstrap admin key would let a compromised worker administer the
// shared org. The API materializes these into its own process.env at boot via
// getInjectableGlobalConfigs, so no HTTP consumer legitimately needs them.
const API_ONLY_CONFIG_KEYS = new Set([
  "FORGEJO_TOKEN",
  "FORGEJO_WEBHOOK_SECRET",
  "API_AGENT_FS_API_KEY",
  "SLACK_SIGNING_SECRET",
  "TRANSCRIPTION_API_KEY",
]);

export function isApiOnlyConfigKey(key: string): boolean {
  return API_ONLY_CONFIG_KEYS.has(key);
}

/** Config rows owned by dedicated API surfaces, not the generic config API. */
export const INTERNAL_CONFIG_KEYS = new Set([
  "onboarding_state",
  "runtime_owner_id",
  TELEMETRY_RANKING_KEY,
]);

export function isInternalConfigKey(key: string): boolean {
  return INTERNAL_CONFIG_KEYS.has(key.toLowerCase());
}

/**
 * Keys every generic config read (HTTP list, resolved and by-id routes, and the
 * get-config / list-config MCP tools) leaves out, whatever the caller's role.
 */
export function isHiddenFromConfigReads(key: string): boolean {
  return isApiOnlyConfigKey(key) || isInternalConfigKey(key);
}

export function internalConfigKeyError(key: string): Error {
  const lower = key.toLowerCase();
  const owner =
    lower === "runtime_owner_id"
      ? "the runtime supervisor"
      : lower === TELEMETRY_RANKING_KEY
        ? "/api/ranking"
        : "/api/onboarding";
  return new Error(`Key '${key}' is managed by ${owner}`);
}

/**
 * Keys only a user (a user token or dashboard session) may write or delete.
 * With RBAC enabled, that user must be an admin. Agents, including the lead,
 * guests and the shared operator key cannot change them. The deployment env
 * can still supply defaults.
 * `UI_SPEC_SCRIPT_ACTIONS` decides which scripts a card button may run.
 *
 * shortcut: this stops direct writes, not a determined holder of the
 * operator key. That key is root: it can create an admin user and mint a
 * token for it (`POST /api/users`, `/mcp-tokens`). Such a holder gains
 * nothing from a pin on `UI_SPEC_SCRIPT_ACTIONS`, because a script action
 * runs as the card's own agent, which the key can already act as. That does
 * not hold for `WORKFLOW_INPUT_ENV_ALLOWLIST`: a holder of the operator key can
 * mint an admin token and widen the list, so the pin there only stops agents
 * and the shared key from changing it through config. A stored value also
 * overrides the deployment env, so an env-set list can be replaced by a stored
 * row. Upgrade to an anchor the key cannot mint
 * (deployment-env only, or an out-of-band human approval) if workers stop
 * holding the operator key.
 */
// WORKFLOW_INPUT_ENV_ALLOWLIST limits which server env vars a workflow can read, so an agent
// (the lead included) must not widen it.
export const RBAC_DEFAULT_ROLE_KEY = "RBAC_DEFAULT_ROLE";

export function normalizeConfigKey(key: string): string {
  return key.toUpperCase() === RBAC_DEFAULT_ROLE_KEY ? RBAC_DEFAULT_ROLE_KEY : key;
}

export class DefaultRoleConfigError extends Error {}

const HUMAN_ONLY_CONFIG_KEYS = new Set([
  "FORGEJO_URL",
  "FORGEJO_REPO",
  "FORGEJO_TOKEN",
  "FORGEJO_WEBHOOK_SECRET",
  "FORGEJO_DISABLE",
  UI_SPEC_SCRIPT_ACTIONS_KEY,
  "WORKFLOW_INPUT_ENV_ALLOWLIST",
  "RESTRICT_WORKER_WRITES",
  RBAC_DEFAULT_ROLE_KEY,
  // Names the origin of the code that an admin installs from the marketplace.
  "EXTENSION_REGISTRY_URL",
]);

export function isHumanOnlyConfigKey(key: string): boolean {
  return HUMAN_ONLY_CONFIG_KEYS.has(key.trim().toUpperCase());
}

export function humanOnlyConfigKeyError(key: string): string {
  if (key.toUpperCase() === RBAC_DEFAULT_ROLE_KEY) {
    return "Changing RBAC_DEFAULT_ROLE requires a user token or dashboard session with full access.";
  }
  return `Changing key '${key}' requires a user token or dashboard user session. With RBAC enabled, the user must be an admin. Agents and the shared API key cannot change it.`;
}

/** A page session acts for its viewer but runs the page author's code. */
export function humanOnlyConfigKeyPageError(key: string): string {
  return `Key '${key}' cannot be changed from a page session. Change it from the dashboard or with a user token.`;
}

export function isReservedConfigKey(key: string): boolean {
  return RESERVED_KEYS.has(key.toUpperCase());
}

export function reservedKeyError(key: string): Error {
  return new Error(
    `Key '${key}' is reserved and cannot be stored in swarm_config. ` +
      `Set it as an environment variable instead.`,
  );
}

/**
 * Per-key value validators run on `upsertSwarmConfig` writes via the HTTP
 * config API. Use this when an invalid value would silently break workers
 * (e.g. typo'd HARNESS_PROVIDER would fall back to "claude" with only a
 * console.warn — the operator wouldn't see why their config was ignored).
 *
 * Returns a human-readable error string when the value is invalid, or
 * `null` when the key has no validator or the value passes.
 */
type ConfigValidator = (value: unknown) => string | null;

const BOOLEAN_LITERALS = ["true", "false", "1", "0"];

/** A conservative window that remains representable by JavaScript Date arithmetic. */
export const MAX_DB_RETENTION_DAYS = 1_000_000;

/**
 * The one source of truth for the retention tick's tuning ranges.
 *
 * db-retention.ts clamps each knob to exactly these bounds and falls back to
 * its default outside them, and VALIDATED_KEYS below rejects out-of-range
 * writes with the same numbers. Both sides read this constant, so the config
 * API cannot accept a value the sweep will silently ignore. It lives here
 * because db-retention.ts already imports from this module; the reverse
 * direction would be a cycle.
 */
export const DB_RETENTION_TUNING_BOUNDS = {
  DB_RETENTION_TICK_BUDGET_MS: { min: 1_000, max: 300_000 },
  DB_RETENTION_CATCHUP_INTERVAL_MS: { min: 5_000, max: 3_600_000 },
  DB_RETENTION_MAX_STATEMENT_MS: { min: 25, max: 5_000 },
} as const;

/**
 * Bounds for the Swarm Apps json column size cap (`APPS_JSON_COLUMN_MAX_BYTES`).
 *
 * `src/apps/definition.ts` reads the knob against exactly these at call time
 * and falls back to its 256 KB default outside them; VALIDATED_KEYS below
 * rejects out-of-range writes with the same numbers, so the config API cannot
 * accept a cap the row store would silently ignore.
 */
export const APPS_JSON_COLUMN_MAX_BYTES_BOUNDS = { min: 1_024, max: 16_777_216 } as const;

/**
 * Bounds for the Swarm Apps definition size caps (`APPS_MAX_MODELS`,
 * `APPS_MAX_COLUMNS_PER_MODEL`, `APPS_MAX_ACTIONS`). `src/apps/definition.ts`
 * reads each knob against the same bounds at write time and falls back to its
 * default outside them; VALIDATED_KEYS rejects out-of-range writes.
 */
export const APPS_DEFINITION_LIMIT_BOUNDS = { min: 1, max: 1_000 } as const;

/**
 * Bounds for the Codex OAuth keep-warm age threshold
 * (`CODEX_OAUTH_KEEP_WARM_MAX_AGE_HOURS`).
 *
 * `src/http/codex-oauth-keep-warm.ts` reads the knob against exactly these at
 * call time and falls back to its default outside them. The 216 h (9 day)
 * ceiling stays under the 9.5 day point where task-time near-expiry refresh
 * takes over, so every accepted value still changes when a slot refreshes.
 */
export const CODEX_OAUTH_KEEP_WARM_MAX_AGE_HOURS_BOUNDS = { min: 1, max: 216 } as const;

/**
 * Bounds for the scheduler polling interval (`SCHEDULER_INTERVAL_MS`).
 *
 * `src/scheduler/scheduler.ts` parses the boot value against exactly these
 * bounds at call time and falls back to its 10-second default outside them, and
 * VALIDATED_KEYS rejects out-of-range writes with the same numbers, so the config
 * API cannot accept a tick the scheduler would silently replace. The 2^31-1 ms
 * ceiling is the largest delay a 32-bit timer honours: `setInterval` clamps a
 * larger one to 1 ms, the tight loop a non-positive delay already causes (#3169).
 */
export const SCHEDULER_INTERVAL_MS_BOUNDS = { min: 1, max: 2_147_483_647 } as const;

/**
 * Decision hosts `SYSTEM_ONE_DEFAULT_PROVIDER` may name: `SYSTEM_ONE_PROVIDER_IDS`
 * in `src/workflows/executors/system-one-providers.ts`, listed here because that
 * module's credential readers would pull the LLM stack into every `db.ts` import.
 * A test keeps the two lists equal.
 */
const SYSTEM_ONE_DEFAULT_PROVIDER_OPTIONS = [
  "typesafe",
  "openrouter",
  "laya",
  "openai",
  "cloudflare",
] as const;

/**
 * Extraction hosts `SYSTEM_ONE_EXTRACT_DEFAULT_PROVIDER` may name: `SYSTEM_ONE_EXTRACT_PROVIDER_IDS`
 * in `src/workflows/executors/system-one-providers.ts`, listed here because that
 * module's credential readers would pull the LLM stack into every `db.ts` import.
 * A test keeps the two lists equal.
 */
const SYSTEM_ONE_EXTRACT_DEFAULT_PROVIDER_OPTIONS = ["cloudflare"] as const;

/** Build `{ KEY: validator }` entries accepting only boolean literals. */
function booleanValidators(keys: string[]): Record<string, ConfigValidator> {
  const message = (key: string) =>
    `Invalid ${key} value (must be one of: ${BOOLEAN_LITERALS.join(", ")})`;
  return Object.fromEntries(
    keys.map((key) => [
      key,
      (value: unknown) => {
        if (typeof value !== "string") return message(key);
        return BOOLEAN_LITERALS.includes(value.trim().toLowerCase()) ? null : message(key);
      },
    ]),
  );
}

/** Build a single `{ KEY: validator }` entry restricted to `options`. */
function scheduleIdsValidator(key: string): Record<string, ConfigValidator> {
  const message = `Invalid ${key} (must be comma-separated schedule UUIDs)`;
  return {
    [key]: (value: unknown) => {
      if (typeof value !== "string") return message;
      return parseFollowUpGateScheduleIds(value).every(isFollowUpGateScheduleId) ? null : message;
    },
  };
}

function enumValidator(key: string, options: string[]): Record<string, ConfigValidator> {
  const listed = options.filter(Boolean).join(", ");
  const message = `Invalid ${key} value (must be one of: ${listed}${options.includes("") ? ", or empty" : ""})`;
  return {
    [key]: (value: unknown) => {
      if (typeof value !== "string") return message;
      return options.includes(value.trim()) ? null : message;
    },
  };
}

/** Build `{ KEY: validator }` entries accepting a Slack emoji shortcode. */
function shortcodeValidators(keys: string[]): Record<string, ConfigValidator> {
  const message = (key: string) =>
    `Invalid ${key} (must be empty to disable, or a Slack emoji shortcode: lowercase letters, digits, _ + ' -, with optional surrounding colons)`;
  return Object.fromEntries(
    keys.map((key) => [
      key,
      (value: unknown) =>
        typeof value === "string" &&
        (value.trim() === "" || normalizeSlackReactionShortcode(value) !== null)
          ? null
          : message(key),
    ]),
  );
}

/** Build `{ KEY: validator }` entries accepting one Telegram reaction emoji, or empty. */
function telegramReactionValidators(keys: string[]): Record<string, ConfigValidator> {
  const message = (key: string) =>
    `Invalid ${key} (must be empty to disable, or one emoji from the Telegram Bot API ReactionTypeEmoji list, such as 👀 👍 👎 ⚡ ✍ 🔥 🎉 🤔 🫡; ✅ and ❌ are not allowed)`;
  return Object.fromEntries(
    keys.map((key) => [
      key,
      (value: unknown) =>
        typeof value === "string" &&
        (value.trim() === "" || normalizeTelegramReactionEmoji(value) !== null)
          ? null
          : message(key),
    ]),
  );
}

/** Build `{ KEY: validator }` entries accepting integers >= `min`. */
function integerValidators(keys: string[], min: number): Record<string, ConfigValidator> {
  return Object.fromEntries(
    keys.map((key) => [
      key,
      (value: unknown) => {
        const str = String(value).trim();
        if (!/^\d+$/.test(str) || Number(str) < min) {
          return `Invalid ${key} (must be an integer >= ${min})`;
        }
        return null;
      },
    ]),
  );
}

/** Build `{ KEY: validator }` entries from a per-key closed range. */
function boundedIntegerValidatorsFor(
  bounds: Record<string, { min: number; max: number }>,
): Record<string, ConfigValidator> {
  const validators: Record<string, ConfigValidator> = {};
  for (const [key, { min, max }] of Object.entries(bounds)) {
    Object.assign(validators, boundedIntegerValidators([key], min, max));
  }
  return validators;
}

/** Build `{ KEY: validator }` entries accepting integers inside a closed range. */
function boundedIntegerValidators(
  keys: string[],
  min: number,
  max: number,
): Record<string, ConfigValidator> {
  return Object.fromEntries(
    keys.map((key) => [
      key,
      (value: unknown) => {
        const str = String(value).trim();
        const parsed = Number(str);
        if (!/^\d+$/.test(str) || !Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
          return `Invalid ${key} (must be an integer between ${min} and ${max})`;
        }
        return null;
      },
    ]),
  );
}

/**
 * Blank or an http(s) URL with no query string or fragment. Returns `invalid`
 * for anything else. Blank is allowed: it is how an operator reverts to the
 * key's fallback without deleting the row.
 */
function validateHttpBaseUrl(value: unknown, invalid: string): string | null {
  if (typeof value !== "string") return invalid;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;

  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:" && url.protocol !== "http:") return invalid;
    if (url.search || url.hash) return invalid;
  } catch {
    return invalid;
  }
  return null;
}

function validateFloatRange(
  key: string,
  value: unknown,
  min: number,
  max: number,
  expectation: string,
): string | null {
  const parsed = Number(String(value).trim());
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    return `Invalid ${key} (must be ${expectation})`;
  }
  return null;
}

export function validateRuntimeTokenTtlHours(value: unknown): string | null {
  const hours = Number(value);
  return typeof value === "string" && Number.isFinite(hours) && hours > 0 && hours <= 168
    ? null
    : "Invalid RUNTIME_TOKEN_TTL_HOURS (must be greater than zero and at most 168)";
}

/**
 * `TASK_AUTO_TITLE_MODEL` pins the task-title model: `provider/model-id` for a
 * provider the internal-ai layer can call, or a bare `claude -p` alias. Empty
 * clears the pin. The model id itself is checked at call time (an unknown id
 * logs and falls through to the next candidate).
 */
export function validateTaskAutoTitleModel(value: unknown): string | null {
  if (typeof value !== "string") return "Invalid TASK_AUTO_TITLE_MODEL (must be a string)";
  const model = value.trim();
  if (!model) return null;
  if (/\s/.test(model) || model.endsWith("/")) {
    return "Invalid TASK_AUTO_TITLE_MODEL (use provider/model-id or a claude -p alias)";
  }
  return kindForModelString(model)
    ? null
    : "Invalid TASK_AUTO_TITLE_MODEL (provider must be openrouter, anthropic, openai, or openai-codex)";
}

/**
 * Docker runtime isolation keys. Empty clears the key. The Docker adapter
 * applies the same rules (`src/runtime-providers/docker.ts`), so a value
 * this guard accepts never fails `checkConfig`.
 */
export function validateDockerRuntime(value: unknown): string | null {
  if (typeof value !== "string") return "Invalid DOCKER_RUNTIME (must be a string)";
  const name = value.trim();
  return !name || /^[A-Za-z0-9._-]+$/.test(name)
    ? null
    : "Invalid DOCKER_RUNTIME (use an OCI runtime name: letters, digits, '.', '-', '_')";
}

export function validateDockerPidsLimit(value: unknown): string | null {
  if (typeof value !== "string") return "Invalid DOCKER_PIDS_LIMIT (must be a string)";
  const limit = value.trim();
  return !limit || (/^[1-9]\d*$/.test(limit) && Number.isSafeInteger(Number(limit)))
    ? null
    : "Invalid DOCKER_PIDS_LIMIT (must be a positive integer, or empty)";
}

export const validateControllerTokenTtlDays = boundedIntegerValidators(
  ["RUNTIME_CONTROLLER_TOKEN_TTL_DAYS"],
  1,
  3650,
).RUNTIME_CONTROLLER_TOKEN_TTL_DAYS!;

export const validateControllerGraceSec = boundedIntegerValidators(
  ["RUNTIME_CONTROLLER_GRACE_SEC"],
  0,
  86_400,
).RUNTIME_CONTROLLER_GRACE_SEC!;

/** Comma-separated env var names; blank entries are ignored. No names means deny all. */
function validateWorkflowInputEnvAllowlist(value: unknown): string | null {
  if (typeof value !== "string") return "WORKFLOW_INPUT_ENV_ALLOWLIST must be a string";
  for (const name of value.split(",").map((part) => part.trim())) {
    if (name !== "" && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      return `WORKFLOW_INPUT_ENV_ALLOWLIST: "${name}" is not an env var name (use comma-separated NAME values)`;
    }
  }
  return null;
}

const VALIDATED_KEYS: Record<string, ConfigValidator> = {
  [RBAC_DEFAULT_ROLE_KEY]: (value) =>
    RoleNameSchema.safeParse(value).success
      ? null
      : "RBAC_DEFAULT_ROLE must be a lowercase role name of at most 40 characters",
  ...booleanValidators(["RESTRICT_WORKER_WRITES"]),
  WORKFLOW_INPUT_ENV_ALLOWLIST: validateWorkflowInputEnvAllowlist,
  [UI_SPEC_SCRIPT_ACTIONS_KEY]: validateScriptActionAllowlist,
  ...booleanValidators(["RUNTIME_POOLS_ENABLED", "DOCKER_HARDENED"]),
  DOCKER_RUNTIME: validateDockerRuntime,
  DOCKER_PIDS_LIMIT: validateDockerPidsLimit,
  ...enumValidator("RUNTIME_DEFAULT_DELIVERY", ["poll", "push"]),
  RUNTIME_TOKEN_TTL_HOURS: validateRuntimeTokenTtlHours,
  RUNTIME_CONTROLLER_TOKEN_TTL_DAYS: validateControllerTokenTtlDays,
  RUNTIME_CONTROLLER_GRACE_SEC: validateControllerGraceSec,
  ...integerValidators(
    [
      "RUNTIME_SUPERVISOR_INTERVAL_MS",
      "RUNTIME_PROVISION_TIMEOUT_SEC",
      "RUNTIME_PROVISION_CONCURRENCY",
      "RUNTIME_PER_TASK_EXIT_GRACE_SEC",
      "RUNTIME_PROVISION_MAX_ATTEMPTS",
      "RUNTIME_CIRCUIT_THRESHOLD",
      "RUNTIME_CIRCUIT_OPEN_MIN",
      "RUNTIME_TOKEN_ROTATE_BEFORE_MIN",
      "RUNTIME_LEASE_RENEW_BEFORE_SEC",
      "RUNTIME_E2B_BUILD_TIMEOUT_SEC",
      "RUNTIME_ROTATE_BEFORE_SEC",
      "E2B_MAX_CONTINUOUS_SEC",
    ],
    1,
  ),
  ...integerValidators(["RUNTIME_SOCKET_GRACE_SEC"], 0),
  ...integerValidators(
    ["RUNTIME_WAKE_GRACE_SEC", "RUNTIME_WAKE_REROUTE_SEC", "RUNTIME_ROUTING_INTERVAL_MS"],
    0,
  ),
  CHAT_SDK_ADAPTERS: validateChatSdkAdaptersValue,
  TASK_TOOL_MANIFESTS: (value) => {
    try {
      if (typeof value !== "string") throw new Error("Expected JSON string");
      parseTaskToolManifest(value);
      return null;
    } catch {
      return "Invalid TASK_TOOL_MANIFESTS (expected JSON with taskTypes and/or schedules maps, each selecting at most 16 known swarm tools)";
    }
  },
  // Owned by /api/ranking (an internal key); parsed here as defense in depth.
  [TELEMETRY_RANKING_KEY.toUpperCase()]: (value) => {
    try {
      if (typeof value !== "string") throw new Error("Expected JSON string");
      parseTelemetryRanking(value);
      return null;
    } catch {
      return "Invalid telemetry_ranking (expected the v1 ranking listing JSON)";
    }
  },
  // MCP tool allowlist: comma-separated names or a JSON array of strings.
  // Unknown names are accepted here and warned about at session init.
  SWARM_ENABLED_TOOLS: (value) => {
    try {
      if (typeof value !== "string") throw new Error("Expected string");
      parseEnabledTools(value);
      return null;
    } catch {
      return "Invalid SWARM_ENABLED_TOOLS (expected comma-separated tool names or a JSON array of strings)";
    }
  },
  COMPANY_EMAIL_DOMAINS: (value) =>
    typeof value === "string" &&
    value
      .split(",")
      .map((domain) => domain.trim())
      .every((domain) => domain === "" || /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(domain))
      ? null
      : "Invalid COMPANY_EMAIL_DOMAINS (expected comma-separated domains, e.g. example.com,example.dev)",
  FEEDBACK_ENDPOINT: (value) => {
    if (typeof value !== "string") {
      return "Invalid FEEDBACK_ENDPOINT (must use HTTPS, or HTTP on a loopback host)";
    }

    try {
      const endpoint = new URL(value.trim());
      const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
      if (endpoint.protocol === "https:") return null;
      if (endpoint.protocol === "http:" && loopbackHosts.has(endpoint.hostname)) return null;
    } catch {
      // Fall through to the shared validation error.
    }

    return "Invalid FEEDBACK_ENDPOINT (must use HTTPS, or HTTP on a loopback host)";
  },
  // OpenAI-compatible model gateway for every OpenRouter consumer (OpenCode and
  // pi-mono sessions, model refreshes, internal summarizers). Call sites append
  // `/models` and `/chat/completions` to it, so a value carrying a query string
  // or a fragment would build a nonsense URL — reject those here rather than
  // letting workers fail one request at a time. Blank is meaningful and allowed:
  // it is how an operator reverts to openrouter.ai without deleting the row.
  OPENAI_DECISIONS_BASE_URL: (value) =>
    typeof value === "string" && (!value.trim() || systemOneEndpointFromBase(value, "/decisions"))
      ? null
      : "Invalid OpenAI Decisions base URL. Use HTTPS (HTTP for loopback) without credentials, query, or fragment.",
  OPENROUTER_BASE_URL: (value) =>
    validateHttpBaseUrl(
      value,
      "Invalid OPENROUTER_BASE_URL (must be an http(s) URL with no query string or fragment, e.g. https://api.example.com/v1. Leave blank for openrouter.ai)",
    ),
  // Browser-facing agent-fs URL for Comb. Blank falls back to AGENT_FS_API_URL.
  AGENT_FS_PUBLIC_URL: (value) =>
    validateHttpBaseUrl(
      value,
      "Invalid AGENT_FS_PUBLIC_URL (must be an http(s) URL with no query string or fragment, e.g. https://agent-fs.example.com. Leave blank to use AGENT_FS_API_URL)",
    ),
  EXTENSION_REGISTRY_URL: (value) =>
    validateHttpBaseUrl(
      value,
      "Invalid EXTENSION_REGISTRY_URL (must be an http(s) URL with no query string or fragment. Leave blank to turn the registry off)",
    ),
  // Where people-facing file links point. Blank keeps the automatic choice.
  ...enumValidator("AGENT_FS_LINK_TARGET", ["dashboard", "live", ""]),
  // Dashboard origin(s), comma-separated; the first is the link base.
  APP_URL: (value) => {
    const invalid =
      "Invalid APP_URL (must be comma-separated http(s) URLs with no query string or fragment, e.g. https://app.example.com)";
    if (typeof value !== "string") return invalid;
    const entries = value.split(",").map((entry) => entry.trim());
    if (value.trim() && entries.some((entry) => !entry)) return invalid;
    return entries.some((entry) => validateHttpBaseUrl(entry, invalid)) ? invalid : null;
  },
  HARNESS_PROVIDER: (value) => {
    const parsed = ProviderNameSchema.safeParse(value);
    if (parsed.success) return null;
    return `Invalid HARNESS_PROVIDER value (must be one of: ${ProviderNameSchema.options.join(", ")})`;
  },
  ...enumValidator("CLAUDE_TRANSPORT", ["cli", "sdk"]),
  ...enumValidator("SCRIPT_EXECUTOR", ["native", "quickjs"]),
  ...enumValidator("BOOT_SCRUB_MODE", ["backfill", "forward-only"]),
  ...enumValidator("TRANSCRIPTION_PROVIDER", ["openai", "elevenlabs", "groq"]),
  SCRIPT_QUICKJS_POOL_SIZE: validateQuickJSPoolSize,
  ...booleanValidators(["SCRIPT_EGRESS_ALLOW_PRIVATE"]),
  SCRIPT_EGRESS_ALLOWLIST: (value) =>
    typeof value === "string" ? validateEgressAllowlist(value) : "Invalid SCRIPT_EGRESS_ALLOWLIST",
  // fail: worker fails a task fast when every key has exhausted the task
  // model's weekly window (Fable/Opus/Sonnet). fallback: legacy random pick.
  ...enumValidator("MODEL_WINDOW_EXHAUSTED_POLICY", ["fail", "fallback"]),
  ...enumValidator("CREDENTIAL_SELECTION_STRATEGY", [...CREDENTIAL_SELECTION_STRATEGIES]),
  ...enumValidator("HEARTBEAT_CHECKLIST_GATE_MODE", ["shadow", "enforce"]),
  ...enumValidator("FOLLOW_UP_GATE_MODE", ["off", "shadow", "enforce"]),
  ...scheduleIdsValidator("FOLLOW_UP_GATE_SCHEDULE_IDS"),
  ...scheduleIdsValidator("FOLLOW_UP_GATE_ENFORCE_SCHEDULE_IDS"),
  ...enumValidator("SYSTEM_ONE_DEFAULT_PROVIDER", [...SYSTEM_ONE_DEFAULT_PROVIDER_OPTIONS]),
  ...enumValidator("SYSTEM_ONE_EXTRACT_DEFAULT_PROVIDER", [
    ...SYSTEM_ONE_EXTRACT_DEFAULT_PROVIDER_OPTIONS,
  ]),
  // Codex credits-exhausted cooldown (ms). Permissive on range here (positive
  // integer) — the worker clamps to [5m, 7d] via resolveCodexCreditsExhaustedCooldownMs.
  CODEX_CREDITS_EXHAUSTED_COOLDOWN_MS: (value) => {
    const str = String(value).trim();
    if (!/^\d+$/.test(str) || Number(str) <= 0) {
      return "Invalid CODEX_CREDITS_EXHAUSTED_COOLDOWN_MS (must be a positive integer of milliseconds)";
    }
    return null;
  },
  SWARM_USE_CLAUDE_BRIDGE: (value) => {
    if (typeof value !== "string") {
      return "Invalid SWARM_USE_CLAUDE_BRIDGE value (must be one of: true, false, 1, 0)";
    }
    const normalized = value.trim().toLowerCase();
    if (["true", "false", "1", "0"].includes(normalized)) return null;
    return "Invalid SWARM_USE_CLAUDE_BRIDGE value (must be one of: true, false, 1, 0)";
  },
  // AWS credential mode for the Bedrock path on the pi harness.
  //   sdk    — AWS SDK default credential chain (env, ~/.aws/*, SSO, IMDS, …)
  //   bearer — explicit Bedrock API key via AWS_BEARER_TOKEN_BEDROCK (required in this mode)
  // When absent the worker infers the mode from MODEL_OVERRIDE (sdk semantics).
  BEDROCK_AUTH_MODE: (value) => {
    if (value === "sdk" || value === "bearer") return null;
    return "Invalid BEDROCK_AUTH_MODE value (must be one of: sdk, bearer)";
  },
  // Logical agent concurrency policy (agent scope) — the authoritative source
  // that upsertSwarmConfigWithPolicyMirror mirrors into agents.maxTasks.
  // Bounded to AgentSchema's maxTasks range [1, 100] so the mirrored column
  // stays schema-valid.
  AGENT_MAX_TASKS: (value) => {
    const str = String(value).trim();
    if (!/^\d+$/.test(str) || Number(str) < 1 || Number(str) > 100) {
      return "Invalid AGENT_MAX_TASKS (must be an integer between 1 and 100)";
    }
    return null;
  },
  // A bare public hostname, as `normalizeOrgWebsite` stores it, or empty to clear it.
  SWARM_ORG_WEBSITE: (value) => {
    const str = String(value).trim();
    return str === "" || normalizeOrgWebsite(str) === str
      ? null
      : "Invalid SWARM_ORG_WEBSITE (must be a public hostname such as example.com, without scheme, www, path or port)";
  },
  ...enumValidator("SWARM_ORG_TEAM_SIZE", ["", ...COMPANY_TEAM_SIZES]),
  ...enumValidator("SWARM_ORG_USE_CASE", ["", ...COMPANY_USE_CASES]),
  ...enumValidator("SWARM_ORG_ACQUISITION_SOURCE", ["", ...COMPANY_ACQUISITION_SOURCES]),
  ...enumValidator("SWARM_ORG_ACQUISITION_ASSISTANT", [
    "",
    ...COMPANY_AI_ASSISTANTS,
    ...LEGACY_AI_ASSISTANTS,
  ]),
  // Free text behind "Other" or "An AI assistant" (the longer cap). Never read into telemetry.
  SWARM_ORG_ACQUISITION_DETAIL: (value) =>
    typeof value === "string" && value.length <= ACQUISITION_PROMPT_MAX
      ? null
      : `Invalid SWARM_ORG_ACQUISITION_DETAIL (must be text of at most ${ACQUISITION_PROMPT_MAX} characters)`,
  ...booleanValidators([
    "SWARM_USED_BY_CONSENT",
    "PUBLIC_RANKING_ENABLED",
    "SWARM_DEV_MODE",
    "MULTI_RUNTIME_ENABLED",
    "CLAUDE_PROMPT_CACHE_TTL_DYNAMIC",
    "STEERING_ENABLED",
    "MEMORY_HYBRID_SEARCH",
    "MEMORY_GRAPH_EXPANSION",
    "HEARTBEAT_DISABLE",
    "HEARTBEAT_PIN_CRASH_RESUME",
    "POOL_AFFINITY_ENFORCEMENT",
    "SCRIPTS_ONLY_MCP",
    "TASK_TOOL_PRELOAD_ENABLED",
    "PI_TOOL_DEFERRAL",
    "PI_CODEMODE",
    "PI_CODEMODE_MODELS",
    "OPENROUTER_APP_ATTRIBUTION",
    "CURSOR_NATIVE_SYSTEM_PROMPT",
    "SLACK_DISABLE",
    "CHAT_SDK_ENABLED",
    TELEGRAM_TASK_TAG_KEY,
    TELEGRAM_DM_THREAD_REPLY_KEY,
    "SLACK_RENDER_V2",
    "SLACK_RENDER_V2_TASK_TREE_ENABLED",
    "SLACK_REPLY_FOOTER_ENABLED",
    "SLACK_RENDER_V2_DELEGATION",
    "SLACK_RENDER_V2_QUIET_LEAD_THREADS",
    "SLACK_BLOCK_EXTERNAL_CHANNELS",
    "SLACK_STOP_BUTTON_ENABLED",
    "SLACK_FEEDBACK_BUTTONS",
    "GITHUB_DISABLE",
    "GITLAB_DISABLE",
    "AZURE_DEVOPS_DISABLE",
    "BITBUCKET_DISABLE",
    "LINEAR_DISABLE",
    "JIRA_DISABLE",
    "AGENTMAIL_DISABLE",
    "ADDITIVE_SLACK",
    "SLACK_THREAD_FOLLOWUP_REQUIRE_MENTION",
    "SLACK_THREAD_WAKE_ON_ANY_MESSAGE",
    "SLACK_LEAVE_THREAD_DISABLE",
    "RBAC_ENABLED",
    "SEED_AUTOMATIONS_ENABLED",
    "SEED_SCRIPTS_ENABLED",
    "SEED_SKILLS_ENABLED",
    "SEED_WORKFLOWS_ENABLED",
    "SEED_SCHEDULES_ENABLED",
    "BUILTIN_EXTENSIONS_INSTALL",
    "RBAC_AUDIT_DISABLED",
    "EXTENSION_ALLOW_INLINE_INSTALL",
    "BUDGET_ADMISSION_DISABLED",
    "MCP_OAUTH_ALLOW_PRIVATE_HOSTS",
    "OTEL_TRACE_POLL",
    "OTEL_TRACE_DB_STATEMENTS",
    "OTEL_EXPORT_API_LOGS",
    "OTEL_PG_METRICS",
    "OTEL_SWARM_METRICS",
    "ANONYMIZED_TELEMETRY",
    "IMPROVEMENTS_ENABLED",
    "SWARM_HIDE_CLOUD_PROMO",
    "DB_QUERY_BOUNDED_ENABLED",
    "DB_QUERY_WORKER_POOL_ENABLED",
    "CLAUDE_TRUST_PRESEED",
    "DB_RETENTION_DRY_RUN",
    "MODEL_AUTO_UPGRADE",
    "COMB_ENABLED",
    "AGENT_FS_PROXY",
    "TASK_AUTO_TITLE_ENABLED",
  ]),
  TASK_AUTO_TITLE_MODEL: validateTaskAutoTitleModel,
  ...enumValidator("INTERNAL_LLM_PROVIDER", ["", ...INTERNAL_LLM_PROVIDER_OPTIONS]),
  ...enumValidator("SLACK_MODE", ["socket", "http"]),
  ...enumValidator("SLACK_THREAD_STEERING", ["off", "lead", "all"]),
  ...enumValidator("SLACK_THREAD_STEERING_MODE", ["steer", "queue"]),
  ...enumValidator("SLACK_SESSION_MIRROR", ["off", "reply", "both"]),
  [SLACK_WORKFLOW_BOT_IDS_KEY]: validateSlackWorkflowBotIds,
  ...shortcodeValidators([
    "SLACK_REACTION_ACCEPTED",
    "SLACK_REACTION_BUFFERED",
    "SLACK_REACTION_NOW",
    "SLACK_REACTION_STEERED",
    "SLACK_REACTION_COMPLETED",
    "SLACK_REACTION_FAILED",
    "SLACK_REACTION_SKIPPED",
    "SLACK_STATUS_ICON_COMPLETED",
  ]),
  // Counts, minutes, and intervals: positive integers. Deliberately permissive
  // on the upper bound — an operator raising a sweep cap is legitimate.
  ...integerValidators(
    [
      "HEARTBEAT_INTERVAL_MS",
      "HEARTBEAT_STALL_THRESHOLD_MIN",
      "HEARTBEAT_STALL_NO_SESSION_MIN",
      "HEARTBEAT_STALL_STALE_HB_MIN",
      "HEARTBEAT_MAX_RESUME_GENERATIONS",
      "MEMORY_RECENCY_HALF_LIFE_DAYS",
      "RBAC_AUDIT_RETENTION_DAYS",
      "WORKFLOW_MAX_ITERATIONS",
      "WORKFLOW_MAX_STEPS_PER_RUN",
      "EXTENSION_HANDLER_TIMEOUT_MS",
      "EXTENSION_MAX_CONSECUTIVE_FAILURES",
      "RUNTIME_STALE_THRESHOLD_MIN",
      "SCRIPT_RUN_CONCURRENCY_CAP",
      "WORKER_API_READY_TIMEOUT_SECONDS",
      "DB_QUERY_HTTP_BUDGET_MS",
      "EVENT_LOOP_STALL_WARN_MS",
      "DB_QUERY_HTTP_MAX_ROWS",
      "DB_QUERY_MCP_BUDGET_MS",
      "DB_QUERY_MCP_MAX_ROWS",
      "AGENT_FS_REQUEST_TIMEOUT_MS",
      "SLACK_CONCLUSION_SETTLE_SEC",
      "SLACK_CARD_MERGE_WINDOW_SEC",
      "SLACK_CONCLUSION_TIMEOUT_MIN",
      "SLACK_TREE_STALL_MIN",
      "SLACK_TASK_WATCHER_INTERVAL_MS",
    ],
    1,
  ),
  // The retention tick's knobs are NOT merely positive. The sweep clamps each
  // to a distinct range and silently substitutes its default outside it, so a
  // permissive "integer >= 1" here accepted settings that never took effect:
  // an operator could save a 500ms tick budget, see it accepted, and have the
  // sweep keep running for the default 30000ms.
  ...boundedIntegerValidatorsFor(DB_RETENTION_TUNING_BOUNDS),
  ...boundedIntegerValidators(
    ["APPS_JSON_COLUMN_MAX_BYTES"],
    APPS_JSON_COLUMN_MAX_BYTES_BOUNDS.min,
    APPS_JSON_COLUMN_MAX_BYTES_BOUNDS.max,
  ),
  ...boundedIntegerValidators(
    ["APPS_MAX_MODELS", "APPS_MAX_COLUMNS_PER_MODEL", "APPS_MAX_ACTIONS"],
    APPS_DEFINITION_LIMIT_BOUNDS.min,
    APPS_DEFINITION_LIMIT_BOUNDS.max,
  ),
  // The scheduler tick is bounded at both ends, and src/scheduler/scheduler.ts
  // parses the boot value against the same range: a delay above the timer ceiling
  // fires after 1 ms, so accepting it would leave the scheduler polling at full
  // speed while the saved value claimed otherwise.
  ...boundedIntegerValidators(
    ["SCHEDULER_INTERVAL_MS"],
    SCHEDULER_INTERVAL_MS_BOUNDS.min,
    SCHEDULER_INTERVAL_MS_BOUNDS.max,
  ),
  // Worker worktree reaper (src/commands/worktree-reaper.ts clamps to the same ranges).
  ...enumValidator("WORKTREE_REAPER_MODE", ["off", "dry-run", "on"]),
  ...boundedIntegerValidators(["WORKTREE_TTL_HOURS"], 1, 2160),
  ...boundedIntegerValidators(["WORKTREE_SWEEP_INTERVAL_MINUTES"], 5, 1440),
  ...boundedIntegerValidators(["VCS_LINK_POLL_MINUTES"], 0, 1440),
  ...boundedIntegerValidators(
    ["CODEX_OAUTH_KEEP_WARM_MAX_AGE_HOURS"],
    CODEX_OAUTH_KEEP_WARM_MAX_AGE_HOURS_BOUNDS.min,
    CODEX_OAUTH_KEEP_WARM_MAX_AGE_HOURS_BOUNDS.max,
  ),
  ...boundedIntegerValidators(
    [
      "SESSION_LOG_RETENTION_DAYS",
      "AGENT_LOG_RETENTION_DAYS",
      "EVENTS_RETENTION_DAYS",
      "SCRIPT_RUNS_RETENTION_DAYS",
      "WORKFLOW_RUNS_RETENTION_DAYS",
      "SESSION_TOKENS_RETENTION_DAYS",
      "OBJECT_EVENTS_RETENTION_DAYS",
      // A kept-version count, not days. The floor of 1 is what guarantees the
      // sweep never deletes the newest version of any (agentId, field).
      "CONTEXT_VERSIONS_KEEP_LATEST",
    ],
    1,
    MAX_DB_RETENTION_DAYS,
  ),
  // 0 is meaningful here: "auto-assign nothing this sweep".
  ...integerValidators(["HEARTBEAT_MAX_AUTO_ASSIGN"], 0),
  ...integerValidators(["RUNNER_PREP_CONCURRENCY"], 1),
  // 0 disables the `latest:...@stable` soak window.
  ...integerValidators(["MODEL_LATEST_SOAK_DAYS"], 0),
  // 0 turns approval auto-cancellation off.
  ...integerValidators(["APPROVAL_REQUEST_AUTO_CANCELLATION_DAYS"], 0),
  // 0 turns the shutdown drain off; the shutdown path clamps to the same limit.
  ...boundedIntegerValidators(["API_DRAIN_MAX_MS"], 0, API_DRAIN_MAX_MS_LIMIT),
  // Chat SDK thread buffer window. 0 or an invalid value falls back to the 10 s
  // default in thread-buffer.ts; above 10 minutes a
  // reply waits longer than any operator expects.
  ...boundedIntegerValidators(["CHAT_SDK_BUFFER_MS"], 1, 600_000),
  // Minutes a Chat SDK thread keeps its owner after the owner's task ends.
  // 0 keeps it only while the task is open; a day is the longest useful window.
  ...boundedIntegerValidators(["CHAT_SDK_OWNER_WINDOW_MIN"], 0, 1440),
  // Telegram answer fold threshold in characters. 0 never folds.
  ...boundedIntegerValidators([TELEGRAM_FOLD_CHARS_KEY], 0, TELEGRAM_FOLD_CHARS_MAX),
  ...telegramReactionValidators(Object.values(TELEGRAM_REACTION_CONFIG_KEYS)),
  // Below ~100 tokens the preamble can't fit a useful summary; above 20000
  // (~80k chars) it risks the SIGTERM-143 context-saturation failure mode
  // the cap exists to prevent (see context-preamble.ts).
  ...boundedIntegerValidators(["CONTEXT_PREAMBLE_MAX_TOKENS"], 100, 20000),
  // 0 turns the one-time context-bound note off; no model window reaches 10M.
  ...boundedIntegerValidators(["CONTEXT_BOUND_NOTE_TOKENS"], 0, 10_000_000),
  MEMORY_MIN_SIMILARITY: (value) =>
    validateFloatRange("MEMORY_MIN_SIMILARITY", value, 0, 1, "between 0 and 1 inclusive"),
  MEMORY_ACCESS_BOOST_MAX: (value) =>
    validateFloatRange(
      "MEMORY_ACCESS_BOOST_MAX",
      value,
      1,
      Number.POSITIVE_INFINITY,
      "a number >= 1",
    ),
};

export function validateConfigValue(key: string, value: unknown): string | null {
  if (key === "FORGEJO_URL" && !forgejoOrigin(String(value)))
    return "Use the exact HTTPS origin pinned by FORGEJO_ALLOWED_ORIGIN on the API.";
  if (key === "FORGEJO_REPO" && !validForgejoRepo(String(value)))
    return "Use owner/repository without a URL or .git suffix.";
  if (
    (key === "FORGEJO_TOKEN" || key === "FORGEJO_WEBHOOK_SECRET") &&
    !/^[\x21-\x7e]{16,256}$/.test(String(value))
  )
    return "Use a secret of 16–256 printable ASCII characters without spaces.";
  if (isTierConfigKey(key)) return validateTierConfigValue(key.toUpperCase(), value);
  const validator = VALIDATED_KEYS[key.toUpperCase()];
  return validator ? validator(value) : null;
}

/**
 * Every check `PUT /api/config` runs before a write: scope and scopeId shape,
 * reserved and internal keys, the per-key value validator and the env-export
 * rule. Shared with HITL `config` questions so the two writers cannot drift.
 */
export function validateConfigEntry(entry: {
  scope: "global" | "agent" | "repo";
  scopeId?: string | null;
  key: string;
  value: unknown;
  exportToEnv?: boolean;
}): string | null {
  if (
    /^forgejo_/i.test(entry.key) &&
    (entry.scope !== "global" || entry.key !== entry.key.toUpperCase())
  )
    return "Forgejo settings require uppercase keys and global scope";
  if (entry.scope === "global" && entry.scopeId) return "Global scope must not have scopeId";
  if ((entry.scope === "agent" || entry.scope === "repo") && !entry.scopeId) {
    return "Agent/repo scope requires scopeId";
  }
  const keyError = invalidConfigKeyError(entry.key);
  if (keyError) return keyError;
  if (isReservedConfigKey(entry.key)) return reservedKeyError(entry.key).message;
  if (isInternalConfigKey(entry.key)) return internalConfigKeyError(entry.key).message;
  if (entry.key.toUpperCase() === RBAC_DEFAULT_ROLE_KEY && entry.scope !== "global") {
    return "RBAC_DEFAULT_ROLE requires global scope";
  }
  return (
    validateConfigValue(entry.key, entry.value) ?? validateExportToEnv(entry.key, entry.exportToEnv)
  );
}

/**
 * Rejects `exportToEnv: true` for keys only the API server reads. Omitting the
 * flag is fine: the write path stores false for those keys.
 */
export function validateExportToEnv(key: string, exportToEnv: boolean | undefined): string | null {
  return exportToEnv === true && isEnvExportRestrictedKey(key)
    ? envExportRestrictedError(key)
    : null;
}
