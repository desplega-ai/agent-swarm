/**
 * Opencode provider adapter (OpenCode 2).
 *
 * OpenCode 2 runs in-process through `@opencode/sdk`: one embedded host per
 * task, no `opencode serve` child or port. Swarm config travels as a string,
 * optionally alongside an operator-supplied native config directory. The swarm
 * plugin is a plain object (`opencode-swarm-plugin.ts`) passed to `OpenCode.create`.
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  baseUrlOverride,
  ignoredBaseUrlVar,
  type OpenAICompatibleProvider,
  openAICompatibleKeyVars,
  openAICompatibleProvider,
  openAICompatibleProviders,
  providerBaseUrl,
  providerForKeyVar,
  providerKeyVars,
} from "@desplega/model-catalog";
import type { OpenCode, OpenCodeEvent } from "@opencode/sdk";
import { contextBoundNoteThreshold, createContextBoundNote } from "../hooks/context-bound-note";
import {
  CONTEXT_FORMULA,
  clampContextPercent,
  getContextWindowSize,
} from "../utils/context-window";
import {
  openAICompatibleKeyLabels,
  splitCredentialPool,
  validateOpencodeCredentials,
} from "../utils/credentials";
import { isSessionSummarySkipped } from "../utils/env-flag";
import { fetchInstalledMcpServers } from "../utils/mcp-server-fetcher";
import { swarmRuntimeInstanceId } from "../utils/multi-runtime";
import {
  DEFAULT_OPENROUTER_BASE_URL,
  getOpenRouterAttributionHeaders,
  getOpenRouterBaseUrl,
} from "../utils/openrouter-base-url";
import {
  IDENTITY_MD_PATH,
  SOUL_MD_PATH,
  TOOLS_MD_PATH,
  WORKSPACE_CLAUDE_MD_PATH,
} from "../utils/profile-paths";
import { discoverProviderModel, parseDiscoveryConfig } from "../utils/provider-model-discovery";
import {
  type EffectiveModelLimits,
  effectiveModelLimits,
  type ModelLimits,
  positiveTokenLimit,
} from "../utils/provider-model-limits";
import { runtimeCatalogModel, snapshotCatalogRows } from "../utils/runtime-model-catalog";
import { registerVolatileSecret, scrubSecrets } from "../utils/secret-scrubber";
import { isTaskClosingCall } from "../utils/task-close";
import { resolveSlashSkillPrompt } from "./codex-skill-resolver";
import { OpenRouterBilling } from "./opencode-billing";
import { type OpencodeNativeSettings, resolveOpencodeNativeConfig } from "./opencode-native-config";
import {
  createOpencodeSwarmPlugin,
  type OpencodeRequestContext,
  type OpencodeToolLister,
} from "./opencode-swarm-plugin";
import {
  apiHeaders,
  autoIndexMemoryFile,
  fireAndForget,
  type SwarmHooksConfig,
  summarizeTranscript,
  syncIdentityFilesToServer,
} from "./pi-mono-extension";
import { applyReasoningEffort, type ReasoningEffort } from "./reasoning-effort";
import {
  BUILTIN_TOOL_GROUP,
  HookCompositionReporter,
  type HookRequestMeasure,
  type HookToolGroup,
  measureHookRequest,
  postHookComposition,
  SWARM_TOOL_GROUP,
  textChars,
} from "./request-composition-hook";
import { resolveOpencodeSdkSpecifier } from "./runtime-dependencies";
import type {
  CostData,
  CredCheckOptions,
  CredStatus,
  ProviderAdapter,
  ProviderEvent,
  ProviderResult,
  ProviderSession,
  ProviderSessionConfig,
  ProviderTraits,
  SteerDelivery,
  SteerDeliveryResult,
  TaskMetadataResolution,
} from "./types";

/**
 * The subset of OpenCode's V1-shaped config we write. OpenCode 2 still reads
 * V1 config (`opencode.json`, `OPENCODE_CONFIG_CONTENT`) and normalizes it in
 * memory, so the ACP target and this adapter share one shape.
 */
export type OpencodeConfig = {
  skills?: string[];
  experimental?: { subagent_depth?: number };
  provider?: Record<
    string,
    {
      /** Env var names OpenCode reads the key from; `[]` stops it reading `process.env`. */
      env?: string[];
      npm?: string;
      name?: string;
      options?: Record<string, unknown>;
      models?: Record<string, { options?: Record<string, unknown>; [key: string]: unknown }>;
    }
  >;
  [key: string]: unknown;
};

/**
 * Map opencode model strings to the env var that satisfies them. Opencode
 * uses the same `provider/model-id` shape as pi-mono — the prefix tells us
 * which key the user must supply.
 */
function opencodeModelToCredKey(modelStr: string | undefined): string | null {
  if (!modelStr) return null;
  if (modelStr.includes("/")) {
    const provider = modelStr.slice(0, modelStr.indexOf("/")).toLowerCase();
    if (provider === "anthropic") return "ANTHROPIC_API_KEY";
    if (provider === "openrouter") return "OPENROUTER_API_KEY";
    if (provider === "openai") return "OPENAI_API_KEY";
    if (provider === "opencode-go") return "OPENCODE_API_KEY";
    // OpenAI-compatible registry providers (`nan`, `helmcode`).
    const direct = openAICompatibleProvider(provider);
    if (direct) return direct.envVar;
  }
  return null;
}

/**
 * Env var names that satisfy `requiredKey`. The runner copies a registry
 * key alias (`HELMCODE_API_NAN`) into its canonical var per task, but a
 * check that reads `process.env` directly sees only the alias.
 */
function credKeyNames(requiredKey: string): readonly string[] {
  const direct = providerForKeyVar(requiredKey);
  return direct ? providerKeyVars(direct) : [requiredKey];
}

/** Keys that satisfy opencode when no model pins a provider. */
const OPENCODE_ANY_KEY_VARS = [
  "OPENROUTER_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "OPENCODE_API_KEY",
  ...openAICompatibleKeyVars(),
];

/**
 * Opencode is satisfied by ANY of:
 *   1. `~/.local/share/opencode/auth.json` exists (the file `opencode auth login`
 *      writes; OpenCode 2 imports it into its credential store on start).
 *   2. `MODEL_OVERRIDE` resolves to a provider-prefixed model — only that
 *      provider's key is required (a registry provider also accepts its key
 *      aliases: `nan/*` takes `HELMCODE_API_NAN`).
 *   3. Otherwise any one of OPENROUTER_API_KEY / ANTHROPIC_API_KEY /
 *      OPENAI_API_KEY / a registry provider key (canonical or alias)
 *      suffices.
 */
export function checkOpencodeCredentials(
  env: Record<string, string | undefined>,
  opts: CredCheckOptions = {},
): CredStatus {
  const homeDir = opts.homeDir ?? env.HOME ?? "/root";
  const probe = opts.fs?.existsSync ?? existsSync;
  const authFile = `${homeDir}/.local/share/opencode/auth.json`;
  if (probe(authFile)) {
    return { ready: true, missing: [], satisfiedBy: "file" };
  }

  const requiredKey = opencodeModelToCredKey(env.MODEL_OVERRIDE);
  if (requiredKey) {
    if (credKeyNames(requiredKey).some((name) => env[name])) {
      return { ready: true, missing: [], satisfiedBy: "env" };
    }
    return {
      ready: false,
      missing: [requiredKey, authFile],
      hint: `MODEL_OVERRIDE=${env.MODEL_OVERRIDE} requires ${requiredKey}; or run \`opencode auth login\` to create ${authFile}.`,
    };
  }

  if (OPENCODE_ANY_KEY_VARS.some((name) => env[name])) {
    return { ready: true, missing: [], satisfiedBy: "env" };
  }
  return {
    ready: false,
    missing: [
      "OPENROUTER_API_KEY",
      "ANTHROPIC_API_KEY",
      "OPENAI_API_KEY",
      ...openAICompatibleProviders().map((p) => p.envVar),
      authFile,
    ],
    hint: `Set one of ${[
      "OPENROUTER_API_KEY",
      "ANTHROPIC_API_KEY",
      "OPENAI_API_KEY",
      ...openAICompatibleKeyLabels(),
    ].join(
      " / ",
    )} (any one suffices), or run \`opencode auth login\` to create ~/.local/share/opencode/auth.json.`,
  };
}

function defaultOpencodeSkillsDir(): string {
  if (process.env.OPENCODE_SKILLS_DIR) {
    return process.env.OPENCODE_SKILLS_DIR;
  }
  return join(process.env.HOME ?? "/home/worker", ".opencode", "skills");
}

// The worker image installs `@opencode/sdk` with `npm install -g`. It stays on
// disk instead of being bundled into the compiled binary because it carries
// native modules (pty, file watcher, tree-sitter).
export { resolveOpencodeSdkSpecifier } from "./runtime-dependencies";

type OpencodeSdk = typeof import("@opencode/sdk");
type LoadedOpencodeSdk = { sdk: OpencodeSdk; version?: string };

/** The embedded host reports no version of its own; read the SDK's package.json. */
function readOpencodeSdkVersion(entry: string): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(join(dirname(entry), "..", "package.json"), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : undefined;
  } catch {
    return undefined;
  }
}

// A variable specifier keeps `bun build --compile` from bundling the SDK.
async function loadOpencodeSdk(): Promise<LoadedOpencodeSdk> {
  const specifier = resolveOpencodeSdkSpecifier();
  const sdk = (await import(specifier)) as OpencodeSdk;
  const entry = specifier.startsWith("/") ? specifier : Bun.resolveSync(specifier, import.meta.dir);
  return { sdk, version: readOpencodeSdkVersion(entry) };
}

let loadOpencodeSdkImpl = loadOpencodeSdk;

export function _setOpencodeSdkLoaderForTests(fn: (() => Promise<LoadedOpencodeSdk>) | null): void {
  loadOpencodeSdkImpl = fn ?? loadOpencodeSdk;
}

/**
 * Route OpenRouter traffic through the configured gateway (see
 * src/utils/openrouter-base-url.ts). opencode's bundled openrouter provider
 * honors `provider.openrouter.options.baseURL`. Mutates `opencodeConfig` in
 * place, and attribute direct OpenRouter requests to Agent Swarm.
 */
export function applyOpenRouterBaseUrlOverride(
  opencodeConfig: OpencodeConfig,
  env: Record<string, string | undefined> = process.env,
): void {
  const openRouterBaseUrl = getOpenRouterBaseUrl(env as NodeJS.ProcessEnv);
  const headers = getOpenRouterAttributionHeaders(openRouterBaseUrl, env);
  const overrideBaseUrl = openRouterBaseUrl !== DEFAULT_OPENROUTER_BASE_URL;
  if (!overrideBaseUrl && Object.keys(headers).length === 0) return;
  opencodeConfig.provider = {
    ...opencodeConfig.provider,
    openrouter: {
      ...opencodeConfig.provider?.openrouter,
      options: {
        ...opencodeConfig.provider?.openrouter?.options,
        ...(overrideBaseUrl ? { baseURL: openRouterBaseUrl } : {}),
        ...(Object.keys(headers).length > 0
          ? {
              headers: {
                ...(opencodeConfig.provider?.openrouter?.options?.headers as
                  | Record<string, string>
                  | undefined),
                ...headers,
                "X-Title": "Agent Swarm",
              },
            }
          : {}),
      },
    },
  };
}

/**
 * OpenCode provider block for an OpenAI-compatible registry provider that
 * OpenCode does not ship (`catalog: "registry"`, e.g. `helmcode`). `apiKey` is
 * a literal key (embedded host) or an `{env:NAME}` reference (ACP
 * subprocess). `baseUrl` is the `<ID>_BASE_URL` override or the registry
 * default. `env: []` keeps OpenCode from reading a key out of `process.env`.
 * A `modelId` missing from the registry (accepted through `allowCustomModel`)
 * gets a bare entry so OpenCode still resolves it instead of falling back to
 * its default model.
 */
export function buildOpenAICompatibleProviderBlock(
  provider: OpenAICompatibleProvider,
  apiKey: string,
  modelId?: string,
  baseUrl: string = provider.baseUrl,
): NonNullable<OpencodeConfig["provider"]>[string] {
  const models: Record<string, Record<string, unknown>> = {};
  for (const m of provider.models) {
    models[m.id] = {
      name: m.name,
      tool_call: true,
      reasoning: m.reasoning,
      limit: { context: m.contextWindow, output: m.maxOutputTokens },
    };
  }
  if (modelId && !models[modelId]) models[modelId] = { name: modelId, tool_call: true };
  return {
    npm: provider.npm,
    name: provider.displayName,
    env: [],
    options: { baseURL: baseUrl, apiKey },
    models,
  };
}

/**
 * Built-in OpenCode providers whose key OpenCode reads from `process.env`:
 * `openrouter`, `opencode-go` plus every registry provider models.dev lists
 * (`catalog: "models.dev"`, e.g. `nan`), which OpenCode ships built in.
 */
function envBoundKeyVars(providerId: string): readonly string[] | undefined {
  if (providerId === "openrouter") return ["OPENROUTER_API_KEY"];
  if (providerId === "opencode-go") return ["OPENCODE_API_KEY"];
  const direct = openAICompatibleProvider(providerId);
  return direct?.catalog === "models.dev" ? providerKeyVars(direct) : undefined;
}

/** Registry providers OpenCode does not ship (`catalog: "registry"`); they get a full custom block. */
function customBlockProvider(providerId: string): OpenAICompatibleProvider | undefined {
  const direct = openAICompatibleProvider(providerId);
  return direct?.catalog === "registry" ? direct : undefined;
}

/**
 * One key from the first non-empty var in `names`. The runner's per-task env
 * already holds one picked pool member; a value that still carries a comma
 * pool (no runner, or `process.env`) yields its first member.
 */
function pickProviderKey(
  env: Record<string, string | undefined>,
  names: readonly string[],
): { key: string; name: string } | undefined {
  for (const name of names) {
    const value = env[name]?.trim();
    if (!value) continue;
    const key = splitCredentialPool(value)[0];
    if (key) return { key, name };
  }
  return undefined;
}

/**
 * Hand the embedded host exactly one key for the active model's provider.
 *
 * Embedded OpenCode reads a built-in provider's key from the shared
 * `process.env`, and that value beats `options.apiKey`. The entrypoint exports
 * a credential pool there as a raw comma list, and a key saved from the
 * dashboard after boot never reaches `process.env` at all, so both 401 without
 * this splice. For `openrouter` and the built-in registry providers (`nan`,
 * `vercel`) it sets `env: []` plus `options.apiKey` (and `options.baseURL`
 * when `<ID>_BASE_URL` is set; a `baseUrlLocked` provider gets none); for registry providers OpenCode does not ship
 * (`helmcode`) it writes the full custom provider block at
 * `<ID>_BASE_URL` or the registry default. No splice when the key is absent
 * (credStatus reports that).
 *
 * The key lives only in the in-memory config string handed to the SDK.
 * Mutates `opencodeConfig` in place and returns the env var the key came from,
 * or `undefined` when nothing was spliced.
 */
export function applyProviderKeySplice(
  opencodeConfig: OpencodeConfig,
  model: string | undefined,
  env: Record<string, string | undefined>,
): { key: string; name: string } | undefined {
  const slash = model?.indexOf("/") ?? -1;
  if (!model || slash <= 0) return undefined;
  const providerId = model.slice(0, slash);
  const modelId = model.slice(slash + 1);

  // OpenCode's built-in openrouter catalog only lists models.dev's OpenRouter
  // section. A model id reached through a gateway override (OPENROUTER_BASE_URL,
  // e.g. a LiteLLM route) can be absent from it, so OpenCode fails the session
  // instead of running the requested model (the same gap buildOpenAICompatibleProviderBlock
  // already closes for custom-block providers). This runs before any key-splice
  // early return below: a credential opencode reads from its own
  // `~/.local/share/opencode/auth.json` never reaches `pickProviderKey`, so a
  // catalog entry computed only on the success path would never be written for
  // that credential source. Only synthesize a bare entry for ids truly missing
  // from the catalog snapshot; an id the catalog already lists (even one it
  // marks non-tool-calling) keeps its real capability flags instead of a
  // blanket `tool_call: true`.
  if (
    providerId === "openrouter" &&
    modelId &&
    !opencodeConfig.provider?.openrouter?.models?.[modelId] &&
    !snapshotCatalogRows("openrouter")[modelId]
  ) {
    opencodeConfig.provider = {
      ...opencodeConfig.provider,
      openrouter: {
        ...opencodeConfig.provider?.openrouter,
        models: {
          ...opencodeConfig.provider?.openrouter?.models,
          [modelId]: { name: modelId, tool_call: true },
        },
      },
    };
  }

  const existing = opencodeConfig.provider?.[providerId];

  const custom = customBlockProvider(providerId);
  if (custom) {
    const picked = pickProviderKey(env, providerKeyVars(custom));
    if (!picked) return undefined;
    const block = buildOpenAICompatibleProviderBlock(
      custom,
      picked.key,
      model.slice(slash + 1),
      providerBaseUrl(custom, env),
    );
    opencodeConfig.provider = {
      ...opencodeConfig.provider,
      [providerId]: {
        ...existing,
        ...block,
        options: { ...existing?.options, ...block.options },
        models: { ...existing?.models, ...block.models },
      },
    };
    return picked;
  }

  const names = envBoundKeyVars(providerId);
  if (!names) return undefined;
  const picked = pickProviderKey(env, names);
  if (!picked) return undefined;
  const direct = openAICompatibleProvider(providerId);
  const baseURL = direct ? baseUrlOverride(direct, env) : undefined;
  const options = { ...existing?.options, ...(baseURL ? { baseURL } : {}), apiKey: picked.key };
  if (direct?.baseUrlLocked) {
    // OpenCode's built-in SDK (AI Gateway) knows its endpoint; any URL here is wrong.
    const ignored = ignoredBaseUrlVar(direct, env);
    if (ignored || options.baseURL !== undefined) {
      console.warn(
        `[opencode] ${ignored ?? `provider.${providerId}.options.baseURL`} is ignored: ${direct.displayName} uses its built-in endpoint`,
      );
    }
    delete options.baseURL;
  }
  opencodeConfig.provider = {
    ...opencodeConfig.provider,
    [providerId]: { ...existing, env: [], options },
  };
  return picked;
}

const SWARM_AGENT_NAME = "swarm";
const MAX_NATIVE_AGENT_ID_LENGTH = 256;

/**
 * Validate and resolve `metadata.nativeAgent` for OpenCode.
 * Rejects reserved/malformed IDs and enforces optional `OPENCODE_ALLOWED_AGENTS`
 * (comma-separated agent IDs on the worker env) when configured.
 */
export function resolveOpencodeNativeAgent(
  metadata: Record<string, unknown> | undefined,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const raw = metadata?.nativeAgent;
  if (raw === undefined || raw === null) return undefined;
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    raw.length > MAX_NATIVE_AGENT_ID_LENGTH ||
    raw.trim() !== raw ||
    raw === SWARM_AGENT_NAME ||
    [...raw].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) ||
    /[\\*?]/.test(raw) ||
    raw.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new Error(
      "Invalid native OpenCode agent selector in metadata.nativeAgent (swarm is reserved)",
    );
  }
  const allowlistRaw = env.OPENCODE_ALLOWED_AGENTS?.trim();
  if (allowlistRaw) {
    const allowed = new Set(
      allowlistRaw
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean),
    );
    if (!allowed.has(raw)) {
      throw new Error(`Native OpenCode agent "${raw}" is not allowed by OPENCODE_ALLOWED_AGENTS`);
    }
  }
  return raw;
}
const TRANSCRIPT_TAIL_CHARS = 20_000;
const TOOL_RESULT_PREVIEW_CHARS = 500;
// The last response body finishes streaming with the step; this only covers
// a read still in flight when the session ends.
const BILLING_SETTLE_MS = 2_000;
// Same liveness window as Claude background work: ping inside the server's
// 15-minute stale-session threshold, but never mask a silent job indefinitely.
const BACKGROUND_HEARTBEAT_INTERVAL_MS = 60_000;
const BACKGROUND_HEARTBEAT_MAX_IDLE_MS = 2 * 60 * 60_000;
const BACKGROUND_HEARTBEAT_REQUEST_MS = 5_000;

/** The swarm MCP server's name in the OpenCode config. */
const SWARM_MCP_SERVER = "swarm";
/** Swarm tools a session cannot report without. OpenCode keys them `swarm_<tool>`. */
const REQUIRED_SWARM_TOOLS = ["store-progress"];
const ADMISSION_POLL_MS = 250;

type SessionEndHooks = {
  /** Cap on session-end network work; host close and completion never wait longer. */
  budgetMs: number;
  /** Cap on swarm MCP connect plus tool discovery before the first prompt. */
  admissionTimeoutMs: number;
  /** Fail closed if a lifecycle read stops responding, even if it ignores cancellation. */
  lifecycleReadTimeoutMs: number;
  syncIdentity: typeof syncIdentityFilesToServer;
};
const DEFAULT_SESSION_HOOKS: SessionEndHooks = {
  budgetMs: 10_000,
  admissionTimeoutMs: 30_000,
  lifecycleReadTimeoutMs: 30_000,
  syncIdentity: syncIdentityFilesToServer,
};
let sessionHooks = DEFAULT_SESSION_HOOKS;

export function _setOpencodeSessionHooksForTests(hooks: Partial<SessionEndHooks> | null): void {
  sessionHooks = hooks ? { ...DEFAULT_SESSION_HOOKS, ...hooks } : DEFAULT_SESSION_HOOKS;
}

/** Resolve after `promise` settles or `ms` elapses, whichever is first. Never rejects. */
async function settleWithin(promise: Promise<unknown>, ms: number, signal?: AbortSignal) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cut = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => resolve(), { once: true });
  });
  try {
    await Promise.race([promise.catch(() => {}), cut]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Wait until the swarm MCP server is connected and its required tools are
 * registered. OpenCode turns a refused or unauthorized server into a status
 * and keeps going, so without this check a session would run without
 * `store-progress`. Returns null when admitted, else the reason.
 */
export async function checkSwarmMcpAdmission(
  host: Pick<OpenCode.Interface, "mcp">,
  directory: string,
  listTools: () => OpencodeToolLister | undefined,
  timeoutMs: number,
  isCancelled: () => boolean = () => false,
): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  let last = "swarm MCP server is not registered";
  while (!isCancelled()) {
    const servers = await host.mcp.list({ location: { directory } });
    const status = servers.data.find((server) => server.name === SWARM_MCP_SERVER)?.status;
    if (status?.status === "failed" || status?.status === "needs_auth") {
      return `swarm MCP server ${status.status}: ${status.error}`;
    }
    if (status?.status === "disabled") return "swarm MCP server is disabled";
    if (status?.status === "connected") {
      const lister = listTools();
      const ids = new Set(lister ? (await lister()).map((tool) => tool.id) : []);
      const missing = REQUIRED_SWARM_TOOLS.filter((tool) => !ids.has(`swarm_${tool}`));
      if (missing.length === 0) return null;
      last = `swarm MCP server connected without required tools: ${missing.join(", ")}`;
    } else if (status) {
      last = `swarm MCP server still ${status.status}`;
    }
    if (Date.now() >= deadline) return `${last} after ${timeoutMs}ms`;
    await Bun.sleep(ADMISSION_POLL_MS);
  }
  return null;
}

function errorMessage(error: unknown, fallback: string): string {
  if (error && typeof error === "object" && "message" in error) {
    return String((error as { message?: unknown }).message ?? fallback);
  }
  return error === undefined ? fallback : String(error);
}

function toolResultText(content: ReadonlyArray<{ type: string; text?: string }> | undefined) {
  return (content ?? [])
    .map((part) => (part.type === "text" ? (part.text ?? "") : `[${part.type}]`))
    .join("");
}

/**
 * Tool name → schema group. OpenCode keys MCP tools `<server>_<tool>`; any
 * other tool is an OpenCode built-in.
 */
function opencodeToolGroupOf(mcpServers: readonly string[]): (name: string) => HookToolGroup {
  // Longest first, so `a_b` wins over `a` for a tool `a_b_x`.
  const servers = [...mcpServers].sort((a, b) => b.length - a.length);
  return (name) => {
    const server = servers.find((candidate) => name.startsWith(`${candidate}_`));
    if (!server) return BUILTIN_TOOL_GROUP;
    if (server === SWARM_MCP_SERVER) return SWARM_TOOL_GROUP;
    return { id: `mcp:${server}`, label: `${server} tool schemas` };
  };
}

/** Measure one primary request from OpenCode's `context` hook event. */
export function measureOpencodeContext(
  event: OpencodeRequestContext,
  groupOf: (name: string) => HookToolGroup,
): HookRequestMeasure {
  return measureHookRequest({
    system: event.system.map((part) => part.text ?? "").join("\n"),
    tools: Object.entries(event.tools).map(([name, tool]) => ({
      name,
      description: tool.description,
      schema: tool.input,
    })),
    messageChars: textChars(event.messages),
    groupOf,
  });
}

export class OpencodeSession implements ProviderSession {
  private listeners: Array<(event: ProviderEvent) => void> = [];
  // The runner attaches its listener after `createSession` resolves; buffer
  // events (session_init first) until then so none are lost.
  private pendingEvents: ProviderEvent[] = [];
  private completionResolve!: (result: ProviderResult) => void;
  private completionPromise: Promise<ProviderResult>;
  private aborted = false;
  private completed = false;
  private terminalCandidate = false;
  private taskCloseCandidate = false;
  // Prompt admission invalidates a candidate, but only execution events make
  // an idle root active. Non-resuming notes must not be queued while idle.
  private rootActive = false;
  private readonly contextBoundNoteId = `msg_${crypto.randomUUID()}`;
  private lifecycleGeneration = 0;
  private checkingLifecycle = false;
  private lifecycleCheckRequested = false;
  private readonly lifecycle = new AbortController();
  private snapshot: AbortController | undefined;
  private readonly ownedSessions = new Set<string>();
  private readonly parents = new Map<string, string>();
  private pendingPrompts = 0;
  private rootExecution = 0;
  private backgroundPending = false;
  private lastOwnedActivityAt = Date.now();
  private backgroundHeartbeat: ReturnType<typeof setInterval> | undefined;
  private heartbeatRequest: AbortController | undefined;
  // Cancels session-end network work when the session is aborted mid-finish.
  private readonly sessionEnd = new AbortController();
  private startedAt = Date.now();

  // `session.usage.updated` carries the cumulative session totals.
  private usage = {
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  };
  private steps = 0;
  private toolNames = new Map<string, string>();
  /** A closing call for this session's own task succeeded; the session stops when its step ends. */
  private taskClosed = false;
  // Assistant text by message, in part order; the runner keeps the last emit.
  private textByMessage = new Map<string, string[]>();
  private transcript: string[] = [];
  /** Set when the session posts harness-hook request composition manifests. */
  composition: HookCompositionReporter | undefined;
  /** Fed each step's prompt size; steers the one-time context-bound note. */
  private readonly observeContextBound: (contextTokens: number | undefined) => Promise<void>;

  constructor(
    private readonly host: OpenCode.Interface,
    private readonly _sessionId: string,
    private model: string,
    private readonly swarm: SwarmHooksConfig,
    private readonly cwd: string,
    private readonly appliedReasoningEffort: ReasoningEffort | null = null,
    private readonly billing?: OpenRouterBilling,
    private readonly effectiveLimits?: Readonly<EffectiveModelLimits>,
  ) {
    this.completionPromise = new Promise<ProviderResult>((resolve) => {
      this.completionResolve = resolve;
    });
    this.ownedSessions.add(_sessionId);
    this.observeContextBound = createContextBoundNote({
      threshold: contextBoundNoteThreshold(swarm.env ?? process.env),
      model: () => this.model,
      window: () => this.effectiveLimits?.context,
      canDeliver: () => !this.completed && !this.aborted && this.rootActive,
      // A steer is promoted at the next step boundary mid-work; `resume: false`
      // leaves an idle session idle. Same route as OpenCode's own Plan reminder.
      inject: (note) =>
        host.sessions.synthetic({
          id: this.contextBoundNoteId,
          sessionID: _sessionId,
          text: note,
          delivery: "steer",
          resume: false,
        }),
    });
  }

  get sessionId(): string {
    return this._sessionId;
  }

  get isFinished(): boolean {
    return this.completed;
  }

  emitSessionInit(
    harnessVariantMeta?: Record<string, unknown>,
    providerMeta?: Record<string, unknown>,
  ): void {
    this.emit({
      type: "session_init",
      sessionId: this._sessionId,
      provider: "opencode",
      harnessVariant: "stock",
      ...(harnessVariantMeta ? { harnessVariantMeta } : {}),
      ...(providerMeta ? { providerMeta } : {}),
    });
  }

  emitProviderEvent(event: ProviderEvent): void {
    this.emit(event);
  }

  recordUserPrompt(text: string): void {
    this.transcript.push(`[user]: ${text}`);
  }

  onEvent(listener: (event: ProviderEvent) => void): void {
    const wasEmpty = this.listeners.length === 0;
    this.listeners.push(listener);
    if (wasEmpty && this.pendingEvents.length > 0) {
      const buffered = this.pendingEvents;
      this.pendingEvents = [];
      for (const ev of buffered) listener(ev);
    }
  }

  private emitDirect(event: ProviderEvent): void {
    if (this.listeners.length === 0) {
      this.pendingEvents.push(event);
      return;
    }
    for (const l of this.listeners) l(event);
  }

  /** Emit `event` plus its scrubbed `raw_log` mirror. */
  private emit(event: ProviderEvent): void {
    this.emitDirect(event);
    this.emitDirect({ type: "raw_log", content: scrubSecrets(JSON.stringify(event)) });
  }

  /** Process one OpenCode 2 event. */
  handleOpencodeEvent(ev: OpenCodeEvent): void {
    if (this.aborted || this.completed) return;

    if (ev.type === "filesystem.changed") {
      this.onFileChanged(ev.data.file);
      return;
    }
    const data = (ev as { data?: { sessionID?: string } }).data;
    if (ev.type === "session.created" && ev.data.parentID) {
      this.parents.set(ev.data.sessionID, ev.data.parentID);
      this.discoverDescendants();
    }
    // Job notifications carry their owner under data.info, not data.sessionID.
    const owner = ev.type === "experimental.job.updated" ? ev.data.info.sessionID : data?.sessionID;
    if (owner && this.ownedSessions.has(owner)) {
      this.lastOwnedActivityAt = Date.now();
      if (ev.type === "experimental.job.updated" && ev.data.info.kind === "subagent") {
        this.ownedSessions.add(ev.data.info.childSessionID);
        this.discoverDescendants();
      }
      this.lifecycleGeneration++;
      if (
        owner === this._sessionId &&
        (ev.type === "session.execution.started" || ev.type === "session.step.started")
      ) {
        this.rootActive = true;
        this.taskCloseCandidate = false;
        this.backgroundPending = false;
        this.stopBackgroundHeartbeat();
        this.terminalCandidate = false;
        this.rootExecution++;
        this.snapshot?.abort(new Error("root execution resumed"));
      }
      this.requestLifecycleCheck();
      this.startBackgroundHeartbeat();
    }
    if (data?.sessionID !== this._sessionId) return;

    this.emitDirect({ type: "raw_log", content: scrubSecrets(JSON.stringify(ev)) });

    switch (ev.type) {
      case "session.step.started": {
        // OpenCode 2 runs its default model when the configured one is not in
        // its catalog, with no error event. Fail instead of billing the task
        // to a model nobody asked for.
        const actual = `${ev.data.model.providerID}/${ev.data.model.id}`;
        if (this.model.includes("/") && actual !== this.model) {
          this.fail(
            `opencode ran ${actual} instead of the requested model ${this.model}; the requested model is not in OpenCode's catalog`,
          );
        }
        break;
      }

      case "session.tool.input.started":
        this.toolNames.set(ev.data.id, ev.data.name);
        break;

      case "session.tool.called": {
        const toolName = this.toolNames.get(ev.data.id) ?? "tool";
        this.transcript.push(`[tool:${toolName}]: ${JSON.stringify(ev.data.input)}`);
        this.emit({
          type: "tool_start",
          toolCallId: ev.data.id,
          toolName,
          // OpenCode's native skill tool names the skill with `id`, not `name`.
          // Normalize only this tool for the shared skill.invoke tracker.
          args:
            toolName === "skill" && typeof ev.data.input?.id === "string"
              ? { ...ev.data.input, name: ev.data.input.id }
              : ev.data.input,
        });
        break;
      }

      case "session.tool.success":
      case "session.tool.failed": {
        const isError = ev.type === "session.tool.failed";
        const result = isError
          ? errorMessage(ev.data.error, "tool failed")
          : toolResultText(ev.data.content);
        this.transcript.push(`[tool result]: ${result.slice(0, TOOL_RESULT_PREVIEW_CHARS)}`);
        this.emit({
          type: "tool_end",
          toolCallId: ev.data.id,
          toolName: this.toolNames.get(ev.data.id) ?? "tool",
          result,
          isError,
        });
        if (!isError && this.closedOwnTask(ev.data)) this.taskClosed = true;
        break;
      }

      case "session.text.ended": {
        const parts = this.textByMessage.get(ev.data.assistantMessageID) ?? [];
        parts[ev.data.ordinal] = ev.data.text;
        this.textByMessage.set(ev.data.assistantMessageID, parts);
        const text = parts.join("").trim();
        if (!text) break;
        this.transcript.push(`[assistant]: ${ev.data.text}`);
        this.emit({
          type: "message",
          role: "assistant",
          content: text,
          messageId: ev.data.assistantMessageID,
        });
        break;
      }

      case "session.step.ended": {
        this.steps++;
        // Per-step usage drives the dashboard's context gauge.
        const t = ev.data.tokens;
        const contextUsed = t.input + t.cache.read + t.cache.write + t.output;
        void this.observeContextBound(t.input + t.cache.read + t.cache.write);
        this.composition?.observeUsage(t.input + t.cache.read + t.cache.write, this.model);
        const contextTotal = getContextWindowSize(
          this.model || "default",
          this.effectiveLimits?.context,
        );
        if (contextTotal > 0 && contextUsed > 0) {
          this.emit({
            type: "context_usage",
            contextUsedTokens: contextUsed,
            contextTotalTokens: contextTotal,
            contextPercent: clampContextPercent(contextUsed, contextTotal) ?? 0,
            outputTokens: t.output,
            contextFormula: CONTEXT_FORMULA,
          });
        }
        break;
      }

      case "session.usage.updated":
        this.usage = { cost: ev.data.cost, tokens: ev.data.tokens };
        // The step that closed the task has reported its usage: stop before the next one.
        if (this.taskClosed) this.endAfterTaskClose();
        break;

      case "session.execution.succeeded":
        this.rootActive = false;
        this.terminalCandidate = true;
        this.requestLifecycleCheck();
        break;

      case "session.execution.failed":
        this.fail(errorMessage(ev.data.error, "opencode session error"));
        break;

      case "session.execution.interrupted":
        this.fail("opencode session was interrupted");
        break;

      case "permission.asked":
        // A headless worker cannot answer a permission prompt.
        this.fail(
          `Permission request received in headless mode (id=${ev.data.id}); aborting session`,
        );
        break;

      default:
        break;
    }
  }

  private discoverDescendants(): void {
    let added = true;
    while (added) {
      added = false;
      for (const [child, parent] of this.parents) {
        if (this.ownedSessions.has(parent) && !this.ownedSessions.has(child)) {
          this.ownedSessions.add(child);
          added = true;
        }
      }
    }
  }

  private startBackgroundHeartbeat(): void {
    if (
      !this.backgroundPending ||
      this.rootActive ||
      this.aborted ||
      this.completed ||
      this.backgroundHeartbeat !== undefined ||
      !this.swarm.apiUrl ||
      !this.swarm.taskId
    )
      return;
    this.backgroundHeartbeat = setInterval(
      () => this.pingBackgroundHeartbeat(),
      BACKGROUND_HEARTBEAT_INTERVAL_MS,
    );
  }

  private stopBackgroundHeartbeat(): void {
    if (this.backgroundHeartbeat !== undefined) clearInterval(this.backgroundHeartbeat);
    this.backgroundHeartbeat = undefined;
    this.heartbeatRequest?.abort();
  }

  private pingBackgroundHeartbeat(): void {
    if (
      !this.backgroundPending ||
      this.rootActive ||
      this.aborted ||
      this.completed ||
      Date.now() - this.lastOwnedActivityAt > BACKGROUND_HEARTBEAT_MAX_IDLE_MS
    ) {
      this.stopBackgroundHeartbeat();
      return;
    }
    if (this.heartbeatRequest) return; // Bound both request duration and concurrency.
    const request = new AbortController();
    this.heartbeatRequest = request;
    const timer = setTimeout(() => request.abort(), BACKGROUND_HEARTBEAT_REQUEST_MS);
    const { apiUrl, taskId } = this.swarm;
    void fetch(`${apiUrl}/api/active-sessions/heartbeat/${encodeURIComponent(taskId!)}`, {
      method: "PUT",
      headers: apiHeaders(this.swarm),
      signal: request.signal,
    })
      .catch(() => {})
      .finally(() => {
        clearTimeout(timer);
        if (this.heartbeatRequest === request) this.heartbeatRequest = undefined;
      });
  }

  private requestLifecycleCheck(): void {
    if (
      (!this.terminalCandidate && !this.taskCloseCandidate) ||
      this.aborted ||
      this.completed ||
      this.pendingPrompts > 0
    )
      return;
    this.lifecycleCheckRequested = true;
    if (this.checkingLifecycle) return;
    this.checkingLifecycle = true;
    void (async () => {
      try {
        do {
          this.lifecycleCheckRequested = false;
          const snapshot = new AbortController();
          this.snapshot = snapshot;
          try {
            await this.checkLifecycle();
          } catch (err) {
            // A resumed root supersedes its old idle wait; it can legitimately
            // run longer than a lifecycle read's budget. All other errors fail closed.
            if (!snapshot.signal.aborted || err !== snapshot.signal.reason) throw err;
          } finally {
            this.snapshot = undefined;
          }
        } while (
          this.lifecycleCheckRequested &&
          (this.terminalCandidate || this.taskCloseCandidate) &&
          !this.aborted &&
          !this.completed &&
          this.pendingPrompts === 0
        );
      } catch (err) {
        this.fail(`opencode lifecycle read failed: ${errorMessage(err, "unknown error")}`);
      } finally {
        this.checkingLifecycle = false;
      }
    })();
  }

  private async readLifecycle<T>(read: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.lifecycle.signal.throwIfAborted();
    const timeout = new AbortController();
    const timer = setTimeout(
      () => timeout.abort(new Error("lifecycle read timed out")),
      sessionHooks.lifecycleReadTimeoutMs,
    );
    const signal = AbortSignal.any([
      this.lifecycle.signal,
      timeout.signal,
      ...(this.snapshot ? [this.snapshot.signal] : []),
    ]);
    let cancel!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      cancel = () => reject(signal.reason);
      if (signal.aborted) cancel();
      else signal.addEventListener("abort", cancel, { once: true });
    });
    try {
      return await Promise.race([
        Promise.resolve().then(() => {
          signal.throwIfAborted();
          return read(signal);
        }),
        cancelled,
      ]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
    }
  }

  private async checkLifecycle(): Promise<void> {
    if (
      typeof this.host.experimental?.session?.wait !== "function" ||
      typeof this.host.experimental?.job?.list !== "function" ||
      typeof this.host.sessions.inbox?.list !== "function" ||
      typeof this.host.sessions.active !== "function"
    ) {
      throw new Error("required SDK lifecycle APIs unavailable; use a compatible @opencode/sdk");
    }
    const generation = this.lifecycleGeneration;
    const stoppingClosedTask = this.taskCloseCandidate && !this.terminalCandidate;
    if (!stoppingClosedTask) {
      await this.readLifecycle((signal) =>
        this.host.experimental.session.wait({ sessionID: this._sessionId }, { signal }),
      );
    }
    // Read in handoff order: a report can move job → inbox → active execution.
    // job.list includes completed but unconsumed jobs, not just running ones.
    const jobs = await this.readLifecycle((signal) =>
      this.host.experimental.job.list(
        { sessionID: this._sessionId, descendants: true },
        { signal },
      ),
    );
    if (!Array.isArray(jobs)) throw new Error("invalid descendant jobs response");
    for (const job of jobs) {
      if (
        !job ||
        typeof job.sessionID !== "string" ||
        !job.sessionID ||
        typeof job.id !== "string" ||
        !job.id ||
        typeof job.kind !== "string" ||
        (job.kind === "subagent" && (typeof job.childSessionID !== "string" || !job.childSessionID))
      ) {
        throw new Error("invalid descendant job identifiers");
      }
      // The SDK's descendant-scoped read establishes ownership even if the
      // session.created event preceded our subscription. Retain IDs after jobs vanish.
      this.ownedSessions.add(job.sessionID);
      if (job.kind === "subagent") this.ownedSessions.add(job.childSessionID);
    }
    this.discoverDescendants();
    let inboxPending = false;
    for (const sessionID of this.ownedSessions) {
      const inbox = await this.readLifecycle((signal) =>
        this.host.sessions.inbox.list({ sessionID }, { signal }),
      );
      if (!Array.isArray(inbox)) throw new Error("invalid session inbox response");
      // A non-resuming reminder can finish admission after root success. It
      // does not represent work or a child report; exclude only our exact note.
      inboxPending ||= inbox.some(
        (item) =>
          !(
            sessionID === this._sessionId &&
            item?.type === "synthetic" &&
            item.id === this.contextBoundNoteId
          ),
      );
    }
    const active = await this.readLifecycle((signal) => this.host.sessions.active({ signal }));
    if (
      !active ||
      typeof active !== "object" ||
      Array.isArray(active) ||
      Object.entries(active).some(([id, value]) => !id || !value || value.type !== "running")
    ) {
      throw new Error("invalid active sessions response");
    }
    if (
      this.aborted ||
      this.completed ||
      (!this.terminalCandidate && !this.taskCloseCandidate) ||
      this.pendingPrompts > 0
    )
      return;
    if (generation !== this.lifecycleGeneration) {
      this.lifecycleCheckRequested = true;
      return;
    }
    if (
      jobs.length > 0 ||
      inboxPending ||
      Object.keys(active).some(
        (id) => this.ownedSessions.has(id) && (!stoppingClosedTask || id !== this._sessionId),
      )
    ) {
      this.backgroundPending = true;
      this.startBackgroundHeartbeat();
      return; // No polling: the next owned session/job event requests another check.
    }
    const completion = this.finish(async () => ({
      exitCode: 0,
      sessionId: this._sessionId,
      cost: await this.buildCostData(false),
      isError: false,
    }));
    if (stoppingClosedTask) {
      void this.host.sessions.interrupt({ sessionID: this._sessionId }).catch(() => {});
    }
    await completion;
  }

  /** Same file triggers the claude and pi hooks act on. */
  private onFileChanged(file: string): void {
    const path = file.startsWith("/") ? file : join(this.cwd, file);
    if (
      path === SOUL_MD_PATH ||
      path === IDENTITY_MD_PATH ||
      (!this.swarm.skipToolsMirror && (path === TOOLS_MD_PATH || path === WORKSPACE_CLAUDE_MD_PATH))
    ) {
      void syncIdentityFilesToServer(this.swarm, "self_edit");
    }
    if (
      path.startsWith("/workspace/personal/memory/") ||
      path.startsWith("/workspace/shared/memory/")
    ) {
      void autoIndexMemoryFile(this.swarm, path);
    }
  }

  /**
   * True when a tool result holds a successful closing call for this session's
   * own task. OpenCode reaches swarm tools through its `execute` tool, which
   * lists the swarm calls of a script in `metadata.toolCalls`, each with a
   * status. `session.tool.success` alone proves nothing: a refused swarm call
   * arrives as a success with an error text.
   */
  private closedOwnTask(data: { metadata?: unknown }): boolean {
    const calls = (data.metadata as { toolCalls?: unknown } | undefined)?.toolCalls;
    if (!Array.isArray(calls)) return false;
    return calls.some((call: { tool?: unknown; status?: unknown; input?: unknown }) => {
      return (
        call?.status === "completed" &&
        typeof call.tool === "string" &&
        isTaskClosingCall(call.tool, call.input, this.swarm.taskId)
      );
    });
  }

  /**
   * The task is closed, so the next step would only restate the stored output.
   * Use the serialized lifecycle check before interrupting: a successful close
   * must not dispose native children or their pending reports.
   */
  private endAfterTaskClose(): void {
    if (this.aborted || this.completed) return;
    this.taskCloseCandidate = true;
    this.requestLifecycleCheck();
  }

  /** Settle the session as failed; also used when the event stream dies. */
  fail(rawMessage: string): void {
    if (this.aborted || this.completed) return;
    // SDK and provider errors can echo request details; the message reaches
    // the runner's logs and the task's failure reason.
    const message = scrubSecrets(rawMessage);
    this.emit({ type: "error", message });
    void this.finish(async () => ({
      exitCode: 1,
      sessionId: this._sessionId,
      cost: await this.buildCostData(true),
      isError: true,
      failureReason: message,
    }));
  }

  private async buildCostData(isError: boolean): Promise<CostData> {
    const { cost, tokens } = this.usage;
    const billed = await this.billing?.settle(BILLING_SETTLE_MS);
    return {
      sessionId: this._sessionId,
      taskId: this.swarm.taskId,
      agentId: this.swarm.agentId,
      ...(billed?.complete
        ? { totalCostUsd: billed.costUsd, harnessCostBilled: true }
        : { totalCostUsd: cost }),
      inputTokens: tokens.input,
      // OpenCode 2's `output` excludes reasoning; both bill at the output rate.
      outputTokens: tokens.output + tokens.reasoning,
      reasoningOutputTokens: tokens.reasoning,
      cacheReadTokens: tokens.cache.read,
      cacheWriteTokens: tokens.cache.write,
      durationMs: Date.now() - this.startedAt,
      numTurns: this.steps,
      model: this.model,
      isError,
      provider: "opencode",
    };
  }

  async waitForCompletion(): Promise<ProviderResult> {
    return this.completionPromise;
  }

  /** Identity sync, session summary, and session close (Stop-hook parity). */
  private async runSessionEnd(signal: AbortSignal): Promise<void> {
    await sessionHooks.syncIdentity(this.swarm, "session_sync", signal);
    if (isSessionSummarySkipped()) {
      console.debug("session_summary skipped (opencode): SKIP_SESSION_SUMMARY is set");
    } else {
      const transcript = this.transcript.join("\n").slice(-TRANSCRIPT_TAIL_CHARS);
      void summarizeTranscript(this.swarm, "opencode", transcript);
    }
    fireAndForget(`${this.swarm.apiUrl}/api/sessions/${this._sessionId}/close`, {
      method: "POST",
      headers: apiHeaders(this.swarm),
    });
  }

  /**
   * Settle the session. Session-end work is bounded and cancellable, so the
   * host always closes and completion always resolves.
   */
  private async finish(settle: ProviderResult | (() => Promise<ProviderResult>)): Promise<void> {
    if (this.completed) return;
    this.completed = true;
    this.backgroundPending = false;
    this.stopBackgroundHeartbeat();
    this.lifecycle.abort();
    const { signal } = this.sessionEnd;
    const result = typeof settle === "function" ? await settle() : settle;
    try {
      if (!this.aborted) {
        await settleWithin(this.runSessionEnd(signal), sessionHooks.budgetMs, signal);
      }
    } finally {
      this.sessionEnd.abort();
      let disposed = false;
      let cleanupFailure: string | undefined;
      await settleWithin(
        Promise.resolve()
          .then(() => this.host.close())
          .then(
            () => {
              disposed = true;
            },
            (err: unknown) => {
              cleanupFailure = scrubSecrets(
                `opencode host close failed; disposal not confirmed: ${errorMessage(err, "unknown error")}`,
              );
            },
          ),
        sessionHooks.budgetMs,
      );
      if (!disposed) {
        cleanupFailure ??= "opencode host close timed out; disposal not confirmed";
        this.emit({ type: "error", message: cleanupFailure });
      }
      const failureReason = this.aborted ? "aborted" : cleanupFailure;
      const finalResult = failureReason
        ? {
            ...result,
            exitCode: 1,
            isError: true,
            failureReason,
            ...(result.cost ? { cost: { ...result.cost, isError: true } } : {}),
          }
        : result;
      if (!finalResult.isError && finalResult.cost) {
        this.emit({ type: "result", cost: finalResult.cost, isError: false });
      }
      this.completionResolve({
        ...finalResult,
        appliedReasoningEffort: this.appliedReasoningEffort,
      });
    }
  }

  async abort(): Promise<void> {
    if (this.aborted) return;
    if (this.completed) {
      // Already finishing: cut the session-end work short and wait for cleanup.
      this.aborted = true;
      this.sessionEnd.abort();
      await this.completionPromise;
      return;
    }
    this.aborted = true;
    this.backgroundPending = false;
    this.stopBackgroundHeartbeat();
    this.lifecycle.abort();
    await settleWithin(
      this.host.sessions.interrupt(
        { sessionID: this._sessionId },
        { signal: AbortSignal.timeout(sessionHooks.budgetMs) },
      ),
      sessionHooks.budgetMs,
    );
    await this.finish({
      exitCode: 1,
      sessionId: this._sessionId,
      isError: true,
      failureReason: "aborted",
    });
  }

  async deliverSteering({ mode, text }: SteerDelivery): Promise<SteerDeliveryResult> {
    if (this.completed || this.aborted) {
      // The host is closed; fail closed so the server promotes the message
      // to a follow-up task (same as pi).
      return { delivered: false, reason: "opencode session already completed" };
    }
    try {
      // `steerModes` advertises queue only, so a "steer" request has already
      // been degraded upstream. Say so explicitly: OpenCode 2 defaults to steer.
      void mode;
      await this.queuePrompt(text);
      this.recordUserPrompt(text);
      return { delivered: true, mode: "queue" };
    } catch (err) {
      return { delivered: false, reason: String(err) };
    }
  }

  /** Prompt admission is not execution completion. Include it in settlement. */
  async queuePrompt(text: string): Promise<void> {
    if (this.completed || this.aborted) throw new Error("opencode session already completed");
    const execution = this.rootExecution;
    const candidate = this.terminalCandidate;
    this.pendingPrompts++;
    this.taskCloseCandidate = false;
    this.terminalCandidate = false;
    this.lifecycleGeneration++;
    try {
      await this.host.sessions.prompt({ sessionID: this._sessionId, text, delivery: "queue" });
      if (this.completed || this.aborted) throw new Error("opencode session already completed");
      // A terminal from the old busy period cannot complete newly queued work.
      if (this.rootExecution === execution) this.terminalCandidate = false;
    } catch (err) {
      if (this.rootExecution === execution) this.terminalCandidate ||= candidate;
      throw err;
    } finally {
      this.pendingPrompts--;
      this.lifecycleGeneration++;
      this.requestLifecycleCheck();
    }
  }
}

export class OpencodeAdapter implements ProviderAdapter {
  constructor(private readonly nativeSettings: OpencodeNativeSettings = {}) {}

  readonly name = "opencode";

  readonly traits: ProviderTraits = {
    hasMcp: true,
    hasToolSearch: false,
    // Same inline-resolver pattern as codex (`resolveSlashSkillPrompt`) — no
    // ambient skill awareness, so the system prompt enumerates them.
    nativeSkillDiscovery: false,
    hasLocalEnvironment: true,
    steerModes: ["queue"],
  };

  validateCredentials(env: Record<string, string | undefined> = {}): string {
    return validateOpencodeCredentials(env);
  }

  skipsRepositoryInstructions(metadata: ProviderSessionConfig["taskMetadata"]): boolean {
    // This runs before task env resolution. Leave selector/allowlist validation
    // at session admission, and omit instructions even if an opt-in later fails.
    return this.nativeSettings.directory !== undefined && metadata?.nativeAgent != null;
  }

  resolveTaskMetadata(
    metadata: Record<string, unknown>,
    config: ProviderSessionConfig,
  ): TaskMetadataResolution {
    const nativeAgent = resolveOpencodeNativeAgent(metadata, config.env ?? process.env);
    if (!nativeAgent) return { handledKeys: [] };
    const slash = config.model.indexOf("/");
    if (config.model && (slash <= 0 || slash === config.model.length - 1)) {
      throw new Error("Native OpenCode agent selection requires a provider/model identifier");
    }
    return { handledKeys: ["nativeAgent"] };
  }

  async createSession(config: ProviderSessionConfig): Promise<ProviderSession> {
    const taskId = config.taskId;
    const env = config.env ?? process.env;
    const nativeAgent = resolveOpencodeNativeAgent(config.taskMetadata, env);
    const nativeConfig =
      nativeAgent === undefined
        ? undefined
        : resolveOpencodeNativeConfig(this.nativeSettings, config.cwd);
    let nativeModel: { providerID: string; id: string } | undefined;
    if (nativeAgent !== undefined && config.model) {
      const slash = config.model.indexOf("/");
      if (slash <= 0 || slash === config.model.length - 1) {
        throw new Error("Native OpenCode agent selection requires a provider/model identifier");
      }
      nativeModel = {
        providerID: config.model.slice(0, slash),
        id: config.model.slice(slash + 1),
      };
    }

    // Build MCP config: swarm endpoint + installed MCP servers
    const installedMcp =
      (await fetchInstalledMcpServers(config.apiUrl, config.apiKey, config.agentId, "opencode")) ??
      {};
    // Same per-boot runtime identity the runner registers with — dispatch
    // tools require it in multi-runtime mode, and it travels as request
    // context, not as a tool argument.
    const runtimeInstanceId = swarmRuntimeInstanceId();
    const mcp: Record<string, unknown> = {
      swarm: {
        type: "remote",
        url: `${config.apiUrl}/mcp`,
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          "X-Agent-ID": config.agentId,
          // Per-task identity, same as claude/codex: gives `store-progress` a
          // default task. The host is per task, so this is not shared.
          "X-Source-Task-Id": taskId,
          ...(config.claimEpoch !== undefined
            ? { "X-Task-Claim-Epoch": String(config.claimEpoch) }
            : {}),
          ...(config.contextKey ? { "X-Context-Key": config.contextKey } : {}),
          ...(runtimeInstanceId ? { "X-Runtime-Instance-ID": runtimeInstanceId } : {}),
          ...config.traceHeaders,
        },
      },
      ...installedMcp,
    };
    const opencodeConfig: OpencodeConfig = {
      $schema: "https://opencode.ai/config.json",
      model: config.model,
      mcp,
      permission: {
        edit: "allow",
        bash: "allow",
        webfetch: "allow",
        doom_loop: "allow",
        external_directory: "allow",
      },
      // The system prompt lives on a config-defined agent; nothing is written
      // into the task's working directory.
      agent: {
        [SWARM_AGENT_NAME]: { mode: "primary", prompt: config.systemPrompt ?? "" },
      },
    };
    if (nativeAgent !== undefined) {
      delete opencodeConfig.agent;
      delete opencodeConfig.permission;
    }
    if (nativeConfig) {
      if (nativeConfig.additionalSkills) opencodeConfig.skills = [nativeConfig.additionalSkills];
      opencodeConfig.experimental = {
        ...opencodeConfig.experimental,
        subagent_depth: nativeConfig.depth,
      };
    }

    // One picked key for the model's provider (D3). It stays in this
    // in-memory config; registering it lets every scrubbed egress redact it
    // even when it never reached `process.env` (a key saved after boot).
    const splicedKey = applyProviderKeySplice(opencodeConfig, config.model, env);
    if (splicedKey) registerVolatileSecret(splicedKey.key, splicedKey.name);

    // Splice the provider-keyed reasoning options into
    // `provider[providerId].models[modelId].options`. `off` (and any
    // capability-rejected level) resolves to `noop`.
    const reasoningApplication = applyReasoningEffort(
      "opencode",
      config.model,
      config.reasoningEffort,
    );
    const appliedReasoningEffort =
      reasoningApplication.kind === "opencode-options" ? (config.reasoningEffort ?? null) : null;
    if (reasoningApplication.kind === "opencode-options") {
      const { providerId, modelId, options } = reasoningApplication;
      const provider = opencodeConfig.provider?.[providerId];
      opencodeConfig.provider = {
        ...opencodeConfig.provider,
        [providerId]: {
          ...provider,
          models: {
            ...provider?.models,
            [modelId]: {
              ...provider?.models?.[modelId],
              options: { ...provider?.models?.[modelId]?.options, ...options },
            },
          },
        },
      };
    }

    applyOpenRouterBaseUrlOverride(opencodeConfig, env);

    // Bind opt-in to the exact resolved inference route, after the existing key
    // splice. Never resolve another key or read an OpenCode auth store to probe.
    const slash = config.model.indexOf("/");
    const providerId = config.model.slice(0, slash);
    const modelId = config.model.slice(slash + 1);
    const discoverySettings = parseDiscoveryConfig(env.PROVIDER_MODEL_DISCOVERY)[providerId];
    let effectiveLimits: Readonly<EffectiveModelLimits> | undefined;
    let discoveryObservation:
      | { observedAt?: number; stale?: boolean; discovered?: ModelLimits }
      | undefined;
    if (slash > 0 && discoverySettings?.mode === "litellm") {
      const provider = opencodeConfig.provider?.[providerId];
      const baseURL = provider?.options?.baseURL;
      const compatible = providerId === "openrouter" || !!openAICompatibleProvider(providerId);
      const sameRoute =
        typeof baseURL === "string" &&
        new URL(baseURL).href.replace(/\/+$/, "") ===
          new URL(discoverySettings.baseURL).href.replace(/\/+$/, "");
      if (compatible && splicedKey && sameRoute) {
        const discovered = await discoverProviderModel({
          provider: providerId,
          modelId,
          baseURL: baseURL as string,
          key: splicedKey.key,
          ttlMs: discoverySettings.ttlMs,
          scope: JSON.stringify([config.agentId, config.vcsRepo ?? null]),
        });
        discoveryObservation = {
          observedAt: discovered.observedAt,
          stale: discovered.stale,
          discovered: discovered.limits,
        };
        const explicit = Object.hasOwn(discoverySettings.limits ?? {}, modelId)
          ? discoverySettings.limits?.[modelId]
          : undefined;
        effectiveLimits = effectiveModelLimits({
          discovered: discovered.limits,
          explicit,
          catalog: runtimeCatalogModel(providerId, modelId)?.limit,
          semantics: discoverySettings.semantics,
        });
        // Safe, selected-model facts only. No endpoint, credential, fingerprint,
        // model inventory or untrusted response/error text crosses this boundary.
        if (discovered.diagnostic)
          console.warn(
            `[opencode] model discovery: ${discovered.diagnostic}${discovered.stale ? " (stale facts)" : ""}; limits source: ${effectiveLimits.source}`,
          );
        const existing = provider?.models?.[modelId];
        opencodeConfig.provider = {
          ...opencodeConfig.provider,
          [providerId]: {
            ...provider,
            models: {
              ...provider?.models,
              [modelId]: {
                ...existing,
                limit: {
                  input: effectiveLimits.input,
                  output: effectiveLimits.output,
                  context: effectiveLimits.context,
                },
              },
            },
          },
        };
      } else {
        console.warn("[opencode] model discovery skipped: no matching resolved credential route");
      }
    }

    const swarm: SwarmHooksConfig = {
      apiUrl: config.apiUrl,
      apiKey: config.apiKey,
      agentId: config.agentId,
      taskId,
      isLead: config.role === "lead",
      env: config.env,
      skipToolsMirror: !!config.instructionFiles,
    };
    const { sdk, version: opencodeVersion } = await loadOpencodeSdkImpl();
    const ignoredInstructionPaths = config.instructionFiles
      ? [
          WORKSPACE_CLAUDE_MD_PATH,
          TOOLS_MD_PATH,
          join(process.env.OPENCODE_TEST_HOME ?? homedir(), ".claude", "CLAUDE.md"),
        ].flatMap((path) => {
          try {
            return [path, realpathSync(path)];
          } catch {
            return [path];
          }
        })
      : undefined;
    let listTools: OpencodeToolLister | undefined;
    let onContext: ((event: OpencodeRequestContext) => void) | undefined;
    const billing = config.model.startsWith("openrouter/") ? new OpenRouterBilling() : undefined;
    let sessionId: string | undefined;
    let nativeAgentError: string | undefined;
    // The config string carries the spliced provider key and the swarm MCP
    // bearer. It goes to the SDK only; nothing logs, writes, or uploads it,
    // and errors raised while the SDK parses it are scrubbed before they
    // propagate to the runner.
    let host: OpenCode.Interface;
    try {
      host = await sdk.OpenCode.create({
        config: {
          content: JSON.stringify(opencodeConfig),
          ...(nativeConfig
            ? { directory: nativeConfig.directory, project: false, claude: false }
            : {}),
        },
        ...(nativeConfig ? { instructions: { claude: false } } : {}),
        plugins: [
          createOpencodeSwarmPlugin(swarm, {
            onToolRegistry: (lister) => {
              listTools = lister;
            },
            ...(billing
              ? {
                  onOpenRouterResponse: (response, owner) => {
                    if (owner === sessionId) billing.observe(response);
                  },
                }
              : {}),
            onContext: (event) => onContext?.(event),
            mcpServers: Object.keys(mcp),
            ...(nativeAgent !== undefined
              ? {
                  nativeAgent: {
                    id: nativeAgent,
                    rootSessionId: () => sessionId,
                    systemPrompt: config.systemPrompt ?? "",
                    onError: (message) => {
                      nativeAgentError = message;
                    },
                  },
                }
              : {}),
            ignoredInstructionPaths,
            omitReadInstructions: nativeConfig !== undefined,
            instructionFiles: config.instructionFiles,
          }),
        ],
        log: {
          level: "warn",
          emit: (entry) => console.warn(scrubSecrets(`[opencode] ${entry.message}`)),
        },
      });
    } catch (err) {
      throw new Error(scrubSecrets(`opencode host failed to start: ${errorMessage(err, "")}`));
    }

    try {
      if (effectiveLimits) {
        // Pinned SDK 2.6.7: model.list returns the post-transform model facts.
        // An unexpectedly higher/missing enforced bound cannot be fixed by a
        // different gauge. Refuse before any prompt; smaller runtime limits win.
        const deadline = Date.now() + 5000;
        // model.list can expose provisional models before config transforms.
        // Plugin inventory is published only after the activation batch settles.
        let activated = false;
        do {
          const plugins = await host.plugin.list(
            { location: { directory: config.cwd } },
            { signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) },
          );
          const swarmPlugin = plugins.data.find((plugin) => plugin.id === "agent-swarm");
          if (swarmPlugin?.state.status === "failed")
            throw new Error("OpenCode plugin activation failed before model reconciliation");
          activated = swarmPlugin?.state.status === "active";
          if (!activated) await Bun.sleep(25);
        } while (!activated && Date.now() < deadline);
        if (!activated)
          throw new Error("OpenCode plugin activation timed out before model reconciliation");
        let selected:
          | Awaited<ReturnType<OpenCode.Interface["model"]["list"]>>["data"][number]
          | undefined;
        do {
          const models = await host.model.list(
            { location: { directory: config.cwd } },
            { signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) },
          );
          selected = models.data.find(
            (model) => model.providerID === providerId && model.id === modelId,
          );
          if (selected || Date.now() >= deadline) break;
          await Bun.sleep(25);
        } while (Date.now() < deadline);
        if (!selected || (selected.type !== undefined && selected.type !== "chat"))
          throw new Error("Discovered model is unavailable in OpenCode runtime");
        const runtime = selected.limit;
        for (const field of ["input", "output", "context"] as const) {
          const bound = effectiveLimits[field];
          if (bound && (!positiveTokenLimit(runtime[field]) || runtime[field] > bound)) {
            throw new Error("OpenCode runtime did not enforce the injected model limits");
          }
        }
        // Only reconcile fields with established facts. An uncovered deployment
        // bound must not return as 'discovered' via SDK catalog/default inheritance.
        effectiveLimits = Object.freeze({
          ...effectiveLimits,
          context: runtime.context,
          ...(effectiveLimits.input ? { input: runtime.input } : {}),
          ...(effectiveLimits.output ? { output: runtime.output } : {}),
        });
      }
      const created = await host.sessions.create({
        location: { directory: config.cwd },
        agent: nativeAgent ?? SWARM_AGENT_NAME,
        ...(nativeModel ? { model: nativeModel } : {}),
      });
      sessionId = created.id;
    } catch (err) {
      await host.close().catch(() => {});
      throw new Error(scrubSecrets(`opencode session create failed: ${errorMessage(err, "")}`));
    }

    const session = new OpencodeSession(
      host,
      sessionId,
      config.model,
      swarm,
      config.cwd,
      appliedReasoningEffort,
      billing,
      effectiveLimits,
    );
    session.emitSessionInit(
      {
        ...(opencodeVersion ? { version: opencodeVersion } : {}),
        ...(effectiveLimits
          ? { modelLimits: { ...effectiveLimits, ...discoveryObservation } }
          : {}),
      },
      nativeAgent !== undefined ? { nativeAgent } : undefined,
    );
    if (config.runnerSessionId && taskId) {
      const composition = new HookCompositionReporter(
        { sessionId: config.runnerSessionId, provider: "opencode" },
        (body) =>
          postHookComposition({ apiUrl: config.apiUrl, taskId, headers: apiHeaders(swarm) }, body),
      );
      session.composition = composition;
      const groupOf = opencodeToolGroupOf(Object.keys(mcp));
      onContext = (event) => {
        // Subagent child sessions share the host; only the task session counts.
        if (event.sessionID !== sessionId) return;
        try {
          composition.observeRequest(measureOpencodeContext(event, groupOf));
        } catch (err) {
          console.warn(`[opencode] Request composition measure failed: ${err}`);
        }
      };
    }

    // Drive the session from the host's event stream. Closing the host ends
    // the stream; ending without a terminal event means the host died.
    void (async () => {
      try {
        for await (const event of host.events.subscribe()) {
          session.handleOpencodeEvent(event);
          if (session.isFinished) break;
        }
        session.fail("runner exited without result: opencode event stream ended");
      } catch (err) {
        session.fail(String(err));
      }
    })();

    void (async () => {
      // Without the swarm tools the model cannot report; fail before prompting.
      const refused = await checkSwarmMcpAdmission(
        host,
        config.cwd,
        () => listTools,
        sessionHooks.admissionTimeoutMs,
        () => session.isFinished,
      );
      if (refused) {
        session.fail(scrubSecrets(`swarm MCP admission failed: ${refused}`));
        return;
      }
      if (session.isFinished) return;
      const prompt = await resolveSlashSkillPrompt(config.prompt, {
        providerLabel: "opencode",
        skillsDir: nativeConfig?.inlineSkills ?? defaultOpencodeSkillsDir(),
        emit: (event) => session.emitProviderEvent(event),
        onInline: config.onPromptSkill,
      });
      session.recordUserPrompt(prompt);
      await session.queuePrompt(prompt);
    })().catch((err: unknown) =>
      session.fail(scrubSecrets(nativeAgentError ?? errorMessage(err, String(err)))),
    );

    return session;
  }

  async canResume(_sessionId: string): Promise<boolean> {
    return false;
  }

  formatCommand(commandName: string): string {
    return `/${commandName}`;
  }
}
