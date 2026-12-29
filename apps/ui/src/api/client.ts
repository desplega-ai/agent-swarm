import type { LiveModelsCatalog } from "@/lib/agent-runtime-models";
import { type Config, getActiveConnection, getConfig } from "@/lib/config";
import type { CompositionManifest } from "@/lib/request-composition";
import { reportedUseCase, reportedUserFunction } from "../../../../src/utils/company-profile";
import type { TaskUiSpec } from "../../../../src/utils/task-ui-spec";
import { allUsersScopeEnabled, SESSION_SCOPE_HEADER } from "../lib/all-users-scope";
import { DASHBOARD_USER_HEADER, dashboardUserIdFor } from "../lib/dashboard-user";
import { withAddressSpace } from "../lib/local-network";
import type { VcsRef } from "../lib/swarm-links";
import { trackWrite } from "../lib/writes-in-flight";
import { type AccessConnection, noteForbidden, noteUnauthorized } from "./access-rejection";
import type {
  AcpRuntimeConfig,
  Agent,
  AgentAvatar,
  AgentMcpServersResponse,
  AgentRuntimeInstancesResponse,
  AgentRuntimeResponse,
  AgentSkillsResponse,
  AgentSlackIcon,
  AgentsResponse,
  AgentTask,
  AgentWithTasks,
  ApiKeyStatusResponse,
  AppActionResponse,
  AppDetail,
  AppIcon,
  AppListItem,
  AppRow,
  ApprovalRequest,
  ApprovalRequestSummariesResponse,
  ApprovalRequestsResponse,
  AppUserConfigResponse,
  AppUserConfigValue,
  AssetDetachResult,
  AssetEntityType,
  AssetKeyAuditResult,
  AssetKeyMapping,
  AssetSummary,
  AttributionByPersonResponse,
  Budget,
  BudgetRefusalsResponse,
  BudgetScope,
  BudgetsResponse,
  ChatSdkStatusResponse,
  ChatSdkTelegramWebhookResponse,
  ChecklistAddRequest,
  ChecklistItem,
  ChecklistResponse,
  ChecklistUpdateRequest,
  ClaudeRuntimeConfig,
  CombReviewBatchInput,
  CombReviewBatchResult,
  CombSkippedComment,
  CreateInviteInput,
  CreateInviteResponse,
  CreateUserInput,
  CredentialMissingAgent,
  CredentialMissingAgentsResponse,
  DashboardCostResponse,
  DurableObjectEntry,
  EventDefinition,
  Extension,
  ExtensionActivateResult,
  ExtensionAssetKind,
  ExtensionBundle,
  ExtensionCatalogItem,
  ExtensionContent,
  ExtensionDeleteResult,
  ExtensionInstallInput,
  ExtensionInstallResult,
  ExtensionInstallSource,
  ExtensionPatchInput,
  ExtensionRegistryDetail,
  ExtensionRegistryList,
  ExtensionRun,
  ExtensionRuntimeGrants,
  ExtensionRuntimeGrantsChange,
  ExtensionVersion,
  FavoriteItemType,
  FavoriteSetResponse,
  FavoritesResponse,
  FeedbackInput,
  FleetBenchmarkResponse,
  FsMeResponse,
  IdentitiesResponse,
  IdentityEvent,
  IdentityEventsResponse,
  Improvement,
  ImprovementsResponse,
  InboxHistoryResponse,
  InboxItemState,
  InboxItemStatus,
  InboxItemType,
  InboxResponse,
  InboxShelf,
  InboxStateResponse,
  InboxStateUpsertResponse,
  InboxStory,
  IntegrationsCatalogResponse,
  IntegrationsSurfaceResponse,
  LinkPreview,
  LogsResponse,
  McpOAuthMetadataResponse,
  McpOAuthStatusResponse,
  McpServer,
  McpServersResponse,
  McpUserConfigResponse,
  Metric,
  MetricRunResult,
  MetricSaveInput,
  MetricSaveResponse,
  MetricsListResponse,
  MintedFsKey,
  MintTokenResponse,
  ModelProfile,
  ModelProfileCheckResult,
  ModelProfileCreateInput,
  ModelProfileUpdateInput,
  ModelTierPreview,
  OAuthAppDiscoveryResult,
  OAuthAuthorization,
  OAuthAuthorizeUrlResult,
  OAuthPreset,
  PageFeedbackPayload,
  PageFeedbackResult,
  PageListItem,
  PageMetadata,
  PagesListResponse,
  PreviewResponse,
  PricingProvider,
  PricingResponse,
  PricingRow,
  PricingTokenClass,
  PromptTemplate,
  PromptTemplateHistory,
  RbacRole,
  RbacRoleCreateInput,
  RbacRoleInput,
  RbacRolesResponse,
  ReasoningEffortLevel,
  ResolveUnmappedInput,
  RuntimeController,
  RuntimeControllerInput,
  RuntimeControllerToken,
  RuntimePool,
  RuntimePoolCreateAgentInput,
  RuntimePoolInput,
  RuntimePoolRuntime,
  SavingsDailyResponse,
  SavingsJobsResponse,
  SavingsScheduleResponse,
  SavingsSummaryResponse,
  SavingsTarget,
  SavingsTier,
  ScheduledTask,
  ScheduledTasksResponse,
  ScriptApiAuthMode,
  ScriptApiRecord,
  ScriptApiWithSecret,
  ScriptConnectionDetailResponse,
  ScriptConnectionKind,
  ScriptConnectionScope,
  ScriptConnectionsResponse,
  ScriptDetail,
  ScriptRunInlineResult,
  ScriptRunStatus,
  ScriptRunsResponse,
  ScriptRunWithJournal,
  ScriptScope,
  ScriptsResponse,
  ScriptTypeDefs,
  ScriptVersion,
  SessionCostsResponse,
  SessionDetailResponse,
  SessionExtrasResponse,
  SessionLog,
  SessionLogsResponse,
  SessionMoveResult,
  SessionPrefixMoveResult,
  SessionShares,
  SessionSharesInput,
  SessionStatusFilter,
  SessionsListResponse,
  SessionTreeResponse,
  SessionTriageFilter,
  Skill,
  SkillFile,
  SkillFilesResponse,
  SkillsResponse,
  SkillUsageDetail,
  SkillUsageSummary,
  SkillUsageWindow,
  Stats,
  SteeringMessage,
  SteeringMessagesResponse,
  SteeringSource,
  SteerMode,
  SteerResult,
  SubmitImprovementInput,
  SubscriptionPlansResponse,
  SwarmConfig,
  SwarmConfigsResponse,
  SwarmModelGroup,
  SwarmRepo,
  SwarmReposResponse,
  TaskAttachment,
  TaskContextResponse,
  TaskLineageResponse,
  TasksResponse,
  TaskTemplate,
  TaskTemplateKind,
  TaskTemplatesResponse,
  TaskWithLogs,
  TelemetryEnableVia,
  UnmappedIdentity,
  UnmappedIdentityRef,
  UnmappedResponse,
  UpdateUserInput,
  UpsertCredentialBindingInput,
  UpsertOAuthAppInput,
  UpsertOAuthAppResult,
  UpsertPromptTemplateInput,
  UpsertScriptConnectionInput,
  UsageSummaryResponse,
  UsedByConsentInput,
  User,
  UserIdentity,
  UserMergeJob,
  UserMergeJobResponse,
  UserRbacRoles,
  UserResponse,
  UsersResponse,
  VcsLinkState,
  WhoamiResponse,
  WorkerToken,
  Workflow,
  WorkflowRun,
  WorkflowRunParent,
  WorkflowRunSlimWithSteps,
  WorkflowRunStatus,
  WorkflowRunStep,
  WorkflowRunStepSlim,
  WorkflowRunSummary,
  WorkflowRunsPage,
  WorkflowRunWithSteps,
  WorkflowSummary,
  WorkflowsResponse,
  WorkflowVersion,
} from "./types";

/**
 * Every request in this file goes through this `fetch`, not the global one.
 * With no stored connection it fails without a request: a request to the
 * default address would open the browser's local network prompt before the
 * `/setup` connect step explains it. A request to a local API gets the Local
 * Network Access hint (`lib/local-network.ts`). A 401 from the swarm API goes
 * to `noteUnauthorized`: the app shell then checks if the saved key still works.
 * A 403 goes to `noteForbidden` with a copy of its body: on an admission
 * refusal the app shell refetches whoami, so the tab follows a role change.
 */
const fetch = (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> =>
  fetchAs(getConfig(), input, init);

/**
 * `fetch` for a request that `connection` issues. The 401 and 403 reports name
 * this connection, the one the request was built for, even when the tab
 * switched connections while it ran.
 */
async function fetchAs(
  connection: Config,
  input: RequestInfo | URL,
  init: RequestInit = {},
): Promise<Response> {
  if (!getActiveConnection()) throw new Error("Not connected to an API yet");
  const url = input instanceof Request ? input.url : String(input);
  // A write counts as in flight until it answers: a pending dashboard update
  // never full-loads the page under it (`lib/writes-in-flight.ts`).
  const method = init.method ?? (input instanceof Request ? input.method : undefined);
  const res = await trackWrite(method, () => globalThis.fetch(input, withAddressSpace(url, init)));
  if (res.status === 401 || res.status === 403) {
    const headers = init.headers ?? (input instanceof Request ? input.headers : undefined);
    const origin = globalThis.location?.origin ?? "http://localhost";
    if (res.status === 401) {
      noteUnauthorized(url, headers, connection, origin);
    } else {
      // A copy: the caller still reads the body.
      void res
        .clone()
        .json()
        .then((body: unknown) => noteForbidden(url, headers, connection, origin, body))
        .catch(() => undefined);
    }
  }
  return res;
}

/**
 * Thrown by `api.triggerWorkflow` when the server returns the frozen
 * `{ error: "TriggerSchemaError", message, details }` 400 contract.
 *
 * `details` carries one human-readable validator message per failed field
 * (e.g. `'pr: missing required property "number"'`). UI surfaces render it
 * as a bulleted list — see `TriggersDetailPanel` payload tester.
 */

/** `GET /api/ranking` (src/http/ranking.ts). */
export interface RankingListing {
  v: 1;
  name: string;
  domain: string;
  category: string;
  subcategory: string | null;
  description: string | null;
  sourceCodeUrl: string | null;
  updatedAt: string;
}

export interface RankingState {
  eligible: boolean;
  missing: Array<"SWARM_ORG_NAME" | "SWARM_ORG_WEBSITE">;
  telemetryOn: boolean;
  enabled: boolean;
  name: string | null;
  domain: string | null;
  listing: RankingListing | null;
  listingMatchesDomain: boolean;
  verifyUrl: string | null;
}

export interface RankingForm {
  category: string;
  subcategory: string | null;
  description: string | null;
}

export interface RankingOptIn {
  domain: string;
  listing: RankingListing;
  verifyUrl: string;
}

export class TriggerSchemaApiError extends Error {
  readonly details: string[];
  readonly validationMessage: string;
  constructor(message: string, details: string[]) {
    super(message);
    this.name = "TriggerSchemaApiError";
    this.details = details;
    this.validationMessage = message;
  }
}

/**
 * Every non-OK `/api/apps/*` answer. `message` is the flattened, human-readable
 * form (what generic error surfaces render); `issues` is the server's own
 * field-level list — `[{ path: "values.density", message: "…" }]` — which
 * schema-driven forms place next to the offending input.
 */
export class AppApiError extends Error {
  readonly status: number;
  readonly issues: { path?: string; message?: string }[];
  constructor(message: string, status: number, issues: { path?: string; message?: string }[]) {
    super(message);
    this.name = "AppApiError";
    this.status = status;
    this.issues = issues;
  }
}

/** A failed onboarding write. `status` tells a 403 (a non-admin cannot write onboarding). */
export class OnboardingApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "OnboardingApiError";
    this.status = status;
  }
}

/**
 * A failed `POST /api/invites`. `code` is the server's error string, so the
 * dialog can tell `user_exists` (409) from other failures.
 */
export class InviteApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  constructor(message: string, status: number, code: string | null) {
    super(message);
    this.name = "InviteApiError";
    this.status = status;
    this.code = code;
  }
}

/**
 * A refused answer to an approval request. `message` is the server's reason;
 * `status` tells a 403 (this credential may not answer) from a 409 (already
 * resolved, or this responder already answered).
 */
class ApprovalRespondError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "ApprovalRespondError";
    this.status = status;
  }
}

/**
 * Inspect a non-OK Response. If the body matches the frozen
 * `{ error: "TriggerSchemaError", message, details }` contract, throw a
 * `TriggerSchemaApiError`. Otherwise throw a generic Error using `genericLabel`.
 *
 * Always throws — never returns. Caller's `if (!res.ok)` guard should be the
 * only branch invoking it.
 */
async function throwTriggerSchemaErrorIfMatch(res: Response, genericLabel: string): Promise<never> {
  try {
    const body = (await res.json()) as unknown;
    if (
      body !== null &&
      typeof body === "object" &&
      (body as { error?: unknown }).error === "TriggerSchemaError"
    ) {
      const message =
        typeof (body as { message?: unknown }).message === "string"
          ? (body as { message: string }).message
          : "Trigger schema validation failed";
      const rawDetails = (body as { details?: unknown }).details;
      const details = Array.isArray(rawDetails)
        ? rawDetails.filter((d): d is string => typeof d === "string")
        : [];
      throw new TriggerSchemaApiError(message, details);
    }
  } catch (e) {
    if (e instanceof TriggerSchemaApiError) throw e;
    // fall through to the generic throw below
  }
  throw new Error(`${genericLabel}: ${res.status}`);
}

/**
 * A failed `/api/fs/*` call (`GET /api/fs/me`, `POST /api/fs/keys`,
 * `POST /api/fs/continue`). `status` picks the message: a 501 (agent-fs too
 * old for named keys), a 409 (account pending), a 400, and the rest.
 */
export class FsApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "FsApiError";
    this.status = status;
  }
}

/**
 * "Send to swarm" failed. A 409 or 503 carries why each comment was left out
 * (an "already-sent" entry names its task when known).
 */
export class CombSendError extends Error {
  readonly status: number;
  readonly skipped: CombSkippedComment[];

  constructor(message: string, status: number, skipped: CombSkippedComment[] = []) {
    super(message);
    this.name = "CombSendError";
    this.status = status;
    this.skipped = skipped;
  }
}

/**
 * A rejected extension install. `POST /api/extensions/install` answers 400 with
 * `{ error: "extension_validation_failed", diagnostics: string[] }` when the
 * catalog bundle fails validation, and 404 for an unknown template; the catalog
 * page renders `diagnostics` inline, one line per finding.
 */
export class ExtensionInstallError extends Error {
  readonly diagnostics: string[];
  constructor(message: string, diagnostics: string[]) {
    super(message);
    this.name = "ExtensionInstallError";
    this.diagnostics = diagnostics;
  }
}

/**
 * A failed runtime pool or controller request. `status` lets the pool delete
 * dialog offer a forced delete on 409 (the pool still has bound agents).
 */
export class RuntimePoolApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "RuntimePoolApiError";
    this.status = status;
  }
}

/**
 * A failed model profile or model group request. `status` tells a 403 (the
 * dashboard key may not write profiles) from a 409 (the profile is in use).
 */
export class ModelsApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "ModelsApiError";
    this.status = status;
  }
}

/** Parse a model profile or group route response or throw a `ModelsApiError`. */
async function modelsResponse<T>(res: Response, label: string): Promise<T> {
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
    throw new ModelsApiError(body.error || body.message || `${label} (${res.status})`, res.status);
  }
  return (await res.json()) as T;
}

/** Parse a runtime pool route response or throw a `RuntimePoolApiError`. */
async function runtimePoolResponse<T>(res: Response, label: string): Promise<T> {
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
    throw new RuntimePoolApiError(
      body.error || body.message || `${label} (${res.status})`,
      res.status,
    );
  }
  return (await res.json()) as T;
}

/**
 * A failed credential pool or Codex account request. `message` is the
 * server's `error` text. A 422 from `POST /api/config/pool-keys` (a key was
 * rejected, nothing was saved) also carries the per-key `checks`.
 */
export class CredentialApiError extends Error {
  readonly status: number;
  readonly checks: import("./types").PoolKeyCheck[];
  constructor(message: string, status: number, checks: import("./types").PoolKeyCheck[] = []) {
    super(message);
    this.name = "CredentialApiError";
    this.status = status;
    this.checks = checks;
  }
}

/** Parse a credential route response or throw a `CredentialApiError`. */
async function credentialResponse<T>(res: Response, label: string): Promise<T> {
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as {
      error?: string;
      checks?: import("./types").PoolKeyCheck[];
    };
    throw new CredentialApiError(
      body.error || `${label} (HTTP ${res.status}).`,
      res.status,
      Array.isArray(body.checks) ? body.checks : [],
    );
  }
  return (await res.json()) as T;
}

/**
 * A write that the managed lock refused (409 `managed_by_extension`): an extension
 * manages the asset, and the write changes a package field or deletes it. Detach
 * the asset (`api.detachAsset`) to change it.
 */
export class ManagedAssetError extends Error {
  readonly kind: ExtensionAssetKind;
  readonly assetId: string;
  readonly extensionId: string;
  readonly extensionName: string;
  /** The package fields the write changes. Empty for a delete. */
  readonly fields: string[];
  constructor(body: {
    error: string;
    kind: ExtensionAssetKind;
    id: string;
    extensionId: string;
    extensionName: string;
    fields?: string[];
  }) {
    super(body.error);
    this.name = "ManagedAssetError";
    this.kind = body.kind;
    this.assetId = body.id;
    this.extensionId = body.extensionId;
    this.extensionName = body.extensionName;
    this.fields = body.fields ?? [];
  }
}

/**
 * The error of a refused asset write: `ManagedAssetError` for the managed lock,
 * otherwise an Error with the server's `error` text, or `label` and the status.
 */
async function assetWriteError(res: Response, label: string): Promise<Error> {
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (res.status === 409 && body.code === "managed_by_extension") {
    return new ManagedAssetError(
      body as unknown as ConstructorParameters<typeof ManagedAssetError>[0],
    );
  }
  return new Error(
    typeof body.error === "string" && body.error ? body.error : `${label}: ${res.status}`,
  );
}

/**
 * `POST /api/extensions/{id}/activate-version` answered 409
 * `runtime_grants_missing`: the version would run as the extension without a
 * grant for `operations`, after the grants of the call. Nothing changed.
 * `granted` is the grant list that the version has now: only to show it and to
 * check the grant limit, never to build a replace. `ungranted` is what its code
 * uses without a grant now. A forced activation grants none of it.
 */
export class RuntimeGrantsMissingError extends Error {
  readonly version: number;
  readonly operations: string[];
  readonly granted: string[];
  readonly ungranted: string[];
  constructor(
    message: string,
    version: number,
    operations: string[],
    granted: string[],
    ungranted: string[],
  ) {
    super(message);
    this.name = "RuntimeGrantsMissingError";
    this.version = version;
    this.operations = operations;
    this.granted = granted;
    this.ungranted = ungranted;
  }
}

/** Parse a worker token route response, or throw the server's own error text. */
async function workerTokenResponse<T>(res: Response, label: string): Promise<T> {
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error || `${label} (${res.status})`);
  }
  return (await res.json()) as T;
}

/** Unwrap the `{ extension }` envelope every extension lifecycle route answers with. */
async function extractExtension(res: Response, label: string): Promise<Extension> {
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error || `${label} (${res.status})`);
  }
  const data = (await res.json()) as { extension: Extension };
  return data.extension;
}

export interface ModelsCatalogResponse {
  source: "live" | "snapshot";
  updatedAt: number | null;
  providers: LiveModelsCatalog;
}

/**
 * The page-meta contract: the list-row fields only. The full read also carries the body,
 * `passwordHash` and design fields, and page-meta is persisted to localStorage.
 */
function toPageMeta(page: Omit<PageListItem, "body">): Omit<PageListItem, "body"> {
  const {
    id,
    key,
    agentId,
    slug,
    title,
    description,
    contentType,
    authMode,
    needsCredentials,
    viewCount,
    createdAt,
    updatedAt,
    app_url,
    api_url,
    favorite,
  } = page;
  return {
    id,
    key,
    agentId,
    slug,
    title,
    description,
    contentType,
    authMode,
    needsCredentials,
    viewCount,
    createdAt,
    updatedAt,
    app_url,
    api_url,
    favorite,
  };
}

/** Runs fetched per workflow for the all-workflows Runs tab. */
export const ALL_WORKFLOW_RUNS_PER_WORKFLOW = 50;
/** Per-workflow run reads in flight at once for the Runs tab. */
export const ALL_WORKFLOW_RUNS_CONCURRENCY = 6;

/** A write that goes on when the page closes. A browser takes at most 64 KB of these at a time. */
function lasting(value: unknown): Pick<RequestInit, "body" | "keepalive"> {
  const body = JSON.stringify(value);
  return { body, keepalive: new Blob([body]).size < 64_000 };
}

class ApiClient {
  private getHeaders(config: Config = getConfig()): HeadersInit {
    const headers: HeadersInit = {
      "Content-Type": "application/json",
    };
    if (config.apiKey) {
      headers.Authorization = `Bearer ${config.apiKey}`;
    }
    // Per-user state (favorites) needs the picked dashboard user: the
    // operator key alone names no person.
    const dashboardUserId = dashboardUserIdFor(config);
    if (dashboardUserId) {
      headers[DASHBOARD_USER_HEADER] = dashboardUserId;
    }
    // The admin "All users" read scope. The server ignores it for anyone it
    // does not let read every session.
    if (allUsersScopeEnabled(config)) {
      headers[SESSION_SCOPE_HEADER] = "all";
    }
    return headers;
  }

  private getBaseUrl(config: Config = getConfig()): string {
    if (import.meta.env.DEV && config.apiUrl === "http://localhost:3013") {
      return "";
    }
    return config.apiUrl;
  }

  /**
   * A fetch with the dashboard's base URL and headers, for hosts that inject
   * one (ObjectEmbed) and for signed calls outside this class. Its 401 and 403
   * reach the access checks. A header in `init` wins (an upload's Content-Type).
   */
  fetchApi = (path: string, init: RequestInit = {}): Promise<Response> => {
    const headers = new Headers(this.getHeaders());
    for (const [name, value] of new Headers(init.headers)) headers.set(name, value);
    return fetch(`${this.getBaseUrl()}${path}`, { ...init, headers });
  };

  /** This file's `fetch` for a caller that builds its own URL and headers (json-render actions). */
  fetchUrl = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
    fetch(input, init);

  /**
   * GET a list endpoint with query params. Cmd+K search uses it: `signal`
   * aborts the request a newer keystroke made stale.
   */
  async getList<T>(
    path: string,
    params: Record<string, string | number | undefined>,
    signal?: AbortSignal,
  ): Promise<T> {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== "") search.set(key, String(value));
    }
    const qs = search.toString();
    const res = await fetch(`${this.getBaseUrl()}${path}${qs ? `?${qs}` : ""}`, {
      headers: this.getHeaders(),
      signal,
    });
    if (!res.ok) {
      throw Object.assign(new Error(`Failed to fetch ${path}: ${res.status}`), {
        status: res.status,
      });
    }
    return res.json();
  }

  async fetchModelsCatalog(): Promise<ModelsCatalogResponse> {
    const url = `${this.getBaseUrl()}/api/models-catalog`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch models catalog: ${res.status}`);
    return res.json();
  }

  async fetchModelTiers(): Promise<{ tiers: ModelTierPreview[] }> {
    const url = `${this.getBaseUrl()}/api/models-catalog/tiers`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch model tiers: ${res.status}`);
    return res.json();
  }

  /** Model profiles, ordered by harness then name; `harness` keeps one harness's. */
  async fetchModelProfiles(harness?: string): Promise<{ profiles: ModelProfile[] }> {
    const query = harness ? `?${new URLSearchParams({ harness })}` : "";
    const url = `${this.getBaseUrl()}/api/model-profiles${query}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch model profiles: ${res.status}`);
    return res.json();
  }

  async createModelProfile(input: ModelProfileCreateInput): Promise<ModelProfile> {
    const res = await fetch(`${this.getBaseUrl()}/api/model-profiles`, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(input),
    });
    return modelsResponse<ModelProfile>(res, "Failed to create model profile");
  }

  async updateModelProfile(name: string, input: ModelProfileUpdateInput): Promise<ModelProfile> {
    const res = await fetch(`${this.getBaseUrl()}/api/model-profiles/${encodeURIComponent(name)}`, {
      method: "PATCH",
      headers: this.getHeaders(),
      body: JSON.stringify(input),
    });
    return modelsResponse<ModelProfile>(res, "Failed to update model profile");
  }

  async deleteModelProfile(name: string): Promise<void> {
    const res = await fetch(`${this.getBaseUrl()}/api/model-profiles/${encodeURIComponent(name)}`, {
      method: "DELETE",
      headers: this.getHeaders(),
    });
    await modelsResponse<{ deleted: true }>(res, "Failed to delete model profile");
  }

  /** Model groups (`GET /api/model-groups`), each an ordered list of profile names. */
  async fetchSwarmModelGroups(): Promise<{ groups: SwarmModelGroup[] }> {
    const res = await fetch(`${this.getBaseUrl()}/api/model-groups`, {
      headers: this.getHeaders(),
    });
    return modelsResponse<{ groups: SwarmModelGroup[] }>(res, "Failed to fetch model groups");
  }

  async createModelGroup(input: {
    name: string;
    description: string | null;
    members: string[];
  }): Promise<SwarmModelGroup> {
    const res = await fetch(`${this.getBaseUrl()}/api/model-groups`, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(input),
    });
    return modelsResponse<SwarmModelGroup>(res, "Failed to create model group");
  }

  /** The description only: the name is fixed and members go through `setModelGroupMembers`. */
  async updateModelGroupDescription(
    name: string,
    description: string | null,
  ): Promise<SwarmModelGroup> {
    const res = await fetch(`${this.getBaseUrl()}/api/model-groups/${encodeURIComponent(name)}`, {
      method: "PATCH",
      headers: this.getHeaders(),
      body: JSON.stringify({ description }),
    });
    return modelsResponse<SwarmModelGroup>(res, "Failed to update model group");
  }

  /** Replaces the whole ordered member list, so it also reorders. */
  async setModelGroupMembers(name: string, members: string[]): Promise<SwarmModelGroup> {
    const res = await fetch(
      `${this.getBaseUrl()}/api/model-groups/${encodeURIComponent(name)}/members`,
      { method: "PUT", headers: this.getHeaders(), body: JSON.stringify({ members }) },
    );
    return modelsResponse<SwarmModelGroup>(res, "Failed to set model group members");
  }

  async deleteModelGroup(name: string): Promise<void> {
    const res = await fetch(`${this.getBaseUrl()}/api/model-groups/${encodeURIComponent(name)}`, {
      method: "DELETE",
      headers: this.getHeaders(),
    });
    await modelsResponse<{ deleted: true }>(res, "Failed to delete model group");
  }

  /** Whether the agent, on its saved harness, can run the profile. Read-only. */
  async fetchModelProfileCheck(agentId: string, profile: string): Promise<ModelProfileCheckResult> {
    const query = new URLSearchParams({ profile });
    const url = `${this.getBaseUrl()}/api/agents/${agentId}/profile-check?${query}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to check model profile: ${res.status}`);
    return res.json();
  }

  async fetchAgents(includeTasks = true): Promise<AgentsResponse> {
    const url = `${this.getBaseUrl()}/api/agents${includeTasks ? "?include=tasks" : ""}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch agents: ${res.status}`);
    return res.json();
  }

  async fetchAgent(id: string, includeTasks = true): Promise<AgentWithTasks> {
    const url = `${this.getBaseUrl()}/api/agents/${id}${includeTasks ? "?include=tasks" : ""}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch agent: ${res.status}`);
    return res.json();
  }

  /**
   * An agent route with `include=credential`. Null when this API does not serve it (400, an
   * older release) or this viewer may not read it (403): a normal answer, not a failure.
   */
  private async fetchWithCredential<T>(path: string): Promise<T | null> {
    const url = `${this.getBaseUrl()}${path}?include=credential`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (res.status === 400 || res.status === 403) return null;
    if (!res.ok) throw new Error(`Failed to fetch worker credentials: ${res.status}`);
    return res.json();
  }

  async fetchAgentsWithCredential(): Promise<Agent[] | null> {
    return (await this.fetchWithCredential<AgentsResponse>("/api/agents"))?.agents ?? null;
  }

  fetchAgentWithCredential(id: string): Promise<Agent | null> {
    return this.fetchWithCredential(`/api/agents/${encodeURIComponent(id)}`);
  }

  /** Create the agent's own token. The plaintext comes back once. Null: it already has one. */
  async createWorkerToken(agentId: string): Promise<WorkerToken | null> {
    const url = `${this.getBaseUrl()}/api/agents/${encodeURIComponent(agentId)}/token`;
    const res = await fetch(url, { method: "POST", headers: this.getHeaders() });
    if (res.status === 409) return null;
    return workerTokenResponse<WorkerToken>(res, "Failed to create the token");
  }

  /** Replace the agent's own token. The plaintext comes back once. Null: it has none. */
  async rotateWorkerToken(agentId: string): Promise<WorkerToken | null> {
    const url = `${this.getBaseUrl()}/api/agents/${encodeURIComponent(agentId)}/token/rotate`;
    const res = await fetch(url, { method: "POST", headers: this.getHeaders() });
    if (res.status === 404) return null;
    return workerTokenResponse<WorkerToken>(res, "Failed to rotate the token");
  }

  /** Revoke every active token of the agent. `revoked` is 0 when it had none. */
  async revokeWorkerToken(agentId: string): Promise<{ revoked: number }> {
    const url = `${this.getBaseUrl()}/api/agents/${encodeURIComponent(agentId)}/token`;
    const res = await fetch(url, { method: "DELETE", headers: this.getHeaders() });
    return workerTokenResponse<{ revoked: number }>(res, "Failed to revoke the token");
  }

  async fetchAgentRuntimeInstances(id: string): Promise<AgentRuntimeInstancesResponse> {
    const url = `${this.getBaseUrl()}/api/agents/${id}/runtime-instances`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch runtime instances: ${res.status}`);
    return res.json();
  }

  async fetchAgentTaskActivity(
    id: string,
    days = 365,
  ): Promise<{ days: { date: string; count: number }[] }> {
    const url = `${this.getBaseUrl()}/api/agents/${id}/task-activity?days=${days}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch agent task activity: ${res.status}`);
    return res.json();
  }

  async fetchAgentRuntime(id: string, repoId?: string): Promise<AgentRuntimeResponse | null> {
    const params = new URLSearchParams();
    if (repoId) params.set("repoId", repoId);
    const query = params.toString();
    const url = `${this.getBaseUrl()}/api/agents/${id}/runtime${query ? `?${query}` : ""}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Failed to fetch agent runtime: ${res.status}`);
    return res.json();
  }

  async updateAgentName(id: string, name: string): Promise<AgentWithTasks> {
    const url = `${this.getBaseUrl()}/api/agents/${id}/name`;
    const res = await fetch(url, {
      method: "PUT",
      headers: this.getHeaders(),
      body: JSON.stringify({ name }),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to update name" }));
      throw new Error(error.error || `Failed to update name: ${res.status}`);
    }
    return res.json();
  }

  async updateAgentProfile(
    id: string,
    profile: {
      role?: string;
      description?: string;
      capabilities?: string[];
      claudeMd?: string;
      soulMd?: string;
      identityMd?: string;
      toolsMd?: string;
      setupScript?: string;
      heartbeatMd?: string;
      /** `null` resets to the deterministic fallback; omit to leave untouched. */
      avatar?: AgentAvatar | null;
      slackIcon?: AgentSlackIcon | null;
    },
  ): Promise<AgentWithTasks> {
    const url = `${this.getBaseUrl()}/api/agents/${id}/profile`;
    const res = await fetch(url, {
      method: "PUT",
      headers: this.getHeaders(),
      body: JSON.stringify(profile),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to update profile" }));
      throw new Error(error.error || `Failed to update profile: ${res.status}`);
    }
    return res.json();
  }

  async updateAgentRuntime(data: {
    id: string;
    repoId?: string;
    harnessProvider:
      | "claude"
      | "codex"
      | "pi"
      | "opencode"
      | "acp"
      | "dsh"
      | "cursor"
      | "amp"
      | "grok"
      | "fx"
      | "antigravity"
      | "vibe";
    /** Ignored when `profile` is set. */
    model?: string | null;
    allowCustomModel?: boolean;
    /** `null` clears `REASONING_EFFORT_OVERRIDE`; omitted leaves it unchanged; a level sets it. */
    reasoningEffort?: ReasoningEffortLevel | null;
    /**
     * Sets the agent's default model profile (`MODEL_PROFILE`). The server
     * rejects it next to `model`, and a model or effort change clears it, so
     * the body then carries neither.
     */
    profile?: string;
    acp?: AcpRuntimeConfig;
    claude?: ClaudeRuntimeConfig;
  }): Promise<AgentWithTasks> {
    const params = new URLSearchParams();
    if (data.repoId) params.set("repoId", data.repoId);
    const query = params.toString();
    const url = `${this.getBaseUrl()}/api/agents/${data.id}/runtime${query ? `?${query}` : ""}`;
    const res = await fetch(url, {
      method: "PATCH",
      headers: this.getHeaders(),
      body: JSON.stringify({
        harness_provider: data.harnessProvider,
        ...(data.profile
          ? { profile: data.profile }
          : {
              model: data.model,
              allow_custom_model: data.allowCustomModel ?? false,
              ...(data.reasoningEffort !== undefined
                ? { reasoning_effort: data.reasoningEffort }
                : {}),
            }),
        ...(data.acp ? { acp: data.acp } : {}),
        ...(data.claude ? { claude: data.claude } : {}),
      }),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to update runtime" }));
      throw new Error(error.error || `Failed to update runtime: ${res.status}`);
    }
    return res.json();
  }

  async fetchTasks(filters?: {
    status?: string;
    agentId?: string;
    scheduleId?: string;
    key?: string;
    keyPrefix?: string;
    search?: string;
    includeHeartbeat?: boolean;
    limit?: number;
    offset?: number;
    /** Phase 2 (≥1.76.0): ISO 8601 timestamp; backend filters createdAt >= value. */
    createdAfter?: string;
    /** Timeline paging: ISO 8601 timestamp; backend filters createdAt < value. */
    createdBefore?: string;
    /** Timeline paging can request stable created-time ordering. */
    orderBy?: "lastUpdatedAt" | "createdAt";
    /** Filter to tasks whose `source` is in this list. Empty/undefined → all. */
    source?: string[];
    /** Exact requester user id, or the sentinel `none` for unattributed (NULL) rows. */
    requestedByUserId?: string;
    /** Row projection; `timeline` is the narrow shape the dashboard timeline draws. */
    fields?: "full" | "slim" | "timeline";
    /** Ask for the filtered `total` (an extra COUNT(*)); only pagers need it. */
    includeTotal?: boolean;
  }): Promise<TasksResponse> {
    const params = new URLSearchParams();
    if (filters?.status) params.set("status", filters.status);
    if (filters?.agentId) params.set("agentId", filters.agentId);
    if (filters?.scheduleId) params.set("scheduleId", filters.scheduleId);
    if (filters?.key) params.set("key", filters.key);
    if (filters?.keyPrefix) params.set("keyPrefix", filters.keyPrefix);
    if (filters?.search) params.set("search", filters.search);
    if (filters?.includeHeartbeat) params.set("includeHeartbeat", "true");
    if (filters?.limit != null) params.set("limit", String(filters.limit));
    if (filters?.offset != null) params.set("offset", String(filters.offset));
    if (filters?.createdAfter) params.set("createdAfter", filters.createdAfter);
    if (filters?.createdBefore) params.set("createdBefore", filters.createdBefore);
    if (filters?.orderBy) params.set("orderBy", filters.orderBy);
    if (filters?.source && filters.source.length > 0)
      params.set("source", filters.source.join(","));
    if (filters?.requestedByUserId) params.set("requestedByUserId", filters.requestedByUserId);
    if (filters?.fields) params.set("fields", filters.fields);
    if (filters?.includeTotal) params.set("includeTotal", "true");
    const queryString = params.toString();
    const url = `${this.getBaseUrl()}/api/tasks${queryString ? `?${queryString}` : ""}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch tasks: ${res.status}`);
    return res.json();
  }

  /** The file attachments of one task (`GET /api/fs/tasks/{id}/files`). */
  async fetchTaskFiles(taskId: string): Promise<{ attachments: TaskAttachment[] }> {
    const url = `${this.getBaseUrl()}/api/fs/tasks/${encodeURIComponent(taskId)}/files`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch task files: ${res.status}`);
    return res.json();
  }

  /** The error carries the HTTP `status` (403: the caller cannot read this session). */
  async fetchTask(id: string): Promise<TaskWithLogs> {
    const url = `${this.getBaseUrl()}/api/tasks/${id}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) {
      throw Object.assign(new Error(`Failed to fetch task: ${res.status}`), {
        status: res.status,
      });
    }
    return res.json();
  }

  /** The error carries the HTTP `status` (403: the caller cannot read this session). */
  async fetchTaskLineage(id: string): Promise<TaskLineageResponse> {
    const url = `${this.getBaseUrl()}/api/tasks/${encodeURIComponent(id)}/lineage`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) {
      throw Object.assign(new Error(`Failed to fetch task lineage: ${res.status}`), {
        status: res.status,
      });
    }
    return res.json();
  }

  async createTask(
    data: {
      task: string;
      key?: string;
      agentId?: string;
      routingReason?: "skill" | "continuity" | "overflow" | "human_pinned" | "reroute_fault";
      routingNote?: string;
      taskType?: string;
      tags?: string[];
      priority?: number;
      dependsOn?: string[];
      /** Phase 3 (≥1.76.0): parent task for grouped/parallel sub-tasks. */
      parentTaskId?: string;
      /** Phase 3 (≥1.76.0): override the wire `source` ("api"|"mcp"|"slack"). */
      source?: string;
      /** Phase 3 (≥1.76.0): identity of the requesting user. */
      requestedByUserId?: string;
      /** Phase 3 (≥1.76.0): cross-ingress conversation/thread context key. */
      contextKey?: string;
      model?: string;
      modelTier?: string;
      profile?: string;
      modelGroup?: string;
      /** Continue a parent's group fallback state while retrying its current profile. */
      continueModelGroup?: boolean;
      effort?: string;
      /** A registered repo (`owner/repo` or its URL); the server stores the repo path. */
      vcsRepo?: string;
      /**
       * Create in `draft` status (#1240) — visible to the owner but not
       * dispatch-eligible. Used while attachments are still uploading; the
       * caller must follow up with `promoteDraftTask` once the batch settles.
       */
      draft?: boolean;
      /** People who get edit access to the session with this message (≥2.24.1). */
      shareWithUserIds?: string[];
    },
    opts?: {
      /**
       * Sent as `Idempotency-Key`: a retry with the same key and body gets the
       * task the first request created, never a second one.
       */
      idempotencyKey?: string;
      /** It goes on when the page closes. */
      lasting?: boolean;
    },
  ): Promise<TaskWithLogs> {
    const url = `${this.getBaseUrl()}/api/tasks`;
    const headers = new Headers(this.getHeaders());
    if (opts?.idempotencyKey) headers.set("Idempotency-Key", opts.idempotencyKey);
    const body = opts?.lasting ? lasting(data) : { body: JSON.stringify(data) };
    const res = await fetch(url, { method: "POST", headers, ...body });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to create task" }));
      throw Object.assign(new Error(error.error || `Failed to create task: ${res.status}`), {
        status: res.status,
      });
    }
    return res.json();
  }

  /**
   * Promote a `draft` task (#1240) out of the pre-dispatch draft state.
   * Idempotent — safe to call on a task that already left `draft`.
   */
  async promoteDraftTask(id: string): Promise<TaskWithLogs> {
    const url = `${this.getBaseUrl()}/api/tasks/${id}/promote-draft`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to promote draft task" }));
      throw new Error(error.error || `Failed to promote draft task: ${res.status}`);
    }
    return res.json();
  }

  async cancelTask(id: string, reason?: string): Promise<{ success: boolean; task: TaskWithLogs }> {
    const url = `${this.getBaseUrl()}/api/tasks/${id}/cancel`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify({ reason }),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to cancel task" }));
      throw new Error(error.error || `Failed to cancel task: ${res.status}`);
    }
    return res.json();
  }

  async pauseTask(id: string): Promise<{ success: boolean; task: TaskWithLogs }> {
    const url = `${this.getBaseUrl()}/api/tasks/${id}/pause`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to pause task" }));
      throw new Error(error.error || `Failed to pause task: ${res.status}`);
    }
    return res.json();
  }

  /** Runs the action a task card Button declares. Throws with the server's error text. */
  async runTaskUiAction(
    id: string,
    actionId: string,
  ): Promise<{
    status: "started" | "already_done" | "refreshed";
    taskId?: string;
    uiSpec?: TaskUiSpec;
  }> {
    const url = `${this.getBaseUrl()}/api/tasks/${encodeURIComponent(id)}/ui-actions/${encodeURIComponent(actionId)}`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to run the card action" }));
      throw new Error(error.error || `Failed to run the card action: ${res.status}`);
    }
    return res.json();
  }

  async resumeTask(id: string): Promise<{ success: boolean; task: TaskWithLogs }> {
    const url = `${this.getBaseUrl()}/api/tasks/${id}/resume`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to resume task" }));
      throw new Error(error.error || `Failed to resume task: ${res.status}`);
    }
    return res.json();
  }

  /**
   * Steering (≥1.122.1). `mode` defaults to `"queue"` server-side; the UI always
   * sends it explicitly (decision 14). We deliberately do NOT send
   * `onUnsupported: "fail"` — the UI already refuses to offer a mode the target
   * harness can't honor (decision 16), so a degrade here would be a server-side
   * surprise rather than a user-visible one.
   */
  async steerTask(
    id: string,
    input: {
      message: string;
      mode: SteerMode;
      requestedByUserId?: string;
      source?: SteeringSource;
      /** Attachments already uploaded to this task. */
      attachmentIds?: string[];
      /** People who get edit access to the session with this message (≥2.24.1). */
      shareWithUserIds?: string[];
    },
  ): Promise<SteerResult> {
    const url = `${this.getBaseUrl()}/api/tasks/${id}/steer`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      // Identify the surface so the steering row is attributed to the dashboard
      // rather than defaulting to a generic "api" caller. A json-render app
      // page passes "app-page".
      body: JSON.stringify({ ...input, source: input.source ?? "ui" }),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to steer task" }));
      throw new Error(error.error || `Failed to steer task: ${res.status}`);
    }
    return res.json();
  }

  async fetchTaskSteeringMessages(taskId: string): Promise<SteeringMessage[]> {
    const url = `${this.getBaseUrl()}/api/tasks/${taskId}/steering-messages`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch steering messages: ${res.status}`);
    const data = (await res.json()) as SteeringMessagesResponse;
    return data.messages;
  }

  async fetchTaskSessionLogs(taskId: string): Promise<SessionLog[]> {
    const url = `${this.getBaseUrl()}/api/tasks/${taskId}/session-logs`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch session logs: ${res.status}`);
    const data = (await res.json()) as SessionLogsResponse;
    return data.logs;
  }

  async fetchTaskContext(taskId: string): Promise<TaskContextResponse> {
    const url = `${this.getBaseUrl()}/api/tasks/${taskId}/context`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch task context: ${res.status}`);
    return res.json();
  }

  /**
   * A task's request composition manifests, one or more per session. An API
   * without the route (older than the manifest) answers 404: no manifests.
   */
  async fetchTaskRequestComposition(taskId: string): Promise<CompositionManifest[]> {
    const url = `${this.getBaseUrl()}/api/tasks/${taskId}/request-composition`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (res.status === 404) return [];
    if (!res.ok) throw new Error(`Failed to fetch request composition: ${res.status}`);
    const data = (await res.json()) as { manifests: CompositionManifest[] };
    return data.manifests;
  }

  async fetchLogs(limit = 100, agentId?: string): Promise<LogsResponse> {
    const params = new URLSearchParams();
    params.set("limit", String(limit));
    if (agentId) params.set("agentId", agentId);
    const url = `${this.getBaseUrl()}/api/logs?${params.toString()}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch logs: ${res.status}`);
    return res.json();
  }

  async fetchStats(): Promise<Stats> {
    const url = `${this.getBaseUrl()}/api/stats`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch stats: ${res.status}`);
    return res.json();
  }

  async fetchMetrics(): Promise<import("./types").SwarmMetrics | null> {
    const url = `${this.getBaseUrl()}/api/metrics`;
    const res = await fetch(url, { headers: this.getHeaders() });
    // Older API servers predate `/api/metrics`. Return null on any non-2xx so
    // consumers hide the sidebar indicators instead of surfacing an error.
    if (!res.ok) return null;
    return res.json();
  }

  async checkHealth(): Promise<{ status: string; version: string }> {
    const url = `${this.getBaseUrl()}/health`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Health check failed: ${res.status}`);
    return res.json();
  }

  async fetchStatus(): Promise<import("./types").StatusResponse | null> {
    const url = `${this.getBaseUrl()}/status`;
    const res = await fetch(url, { headers: this.getHeaders() });
    // 404 = older API server without /status. Return null so consumers can
    // hide the home page + sidebar entry instead of erroring.
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Failed to fetch status: ${res.status}`);
    return res.json();
  }

  /**
   * First-run onboarding state + live signals. `null` on 404: the API predates
   * `/api/onboarding`, so the UI keeps today's behavior (no stepper, pill, or card).
   */
  async fetchOnboarding(): Promise<import("./types").OnboardingResponse | null> {
    const url = `${this.getBaseUrl()}/api/onboarding`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Failed to fetch onboarding: ${res.status}`);
    return res.json();
  }

  async updateOnboarding(
    action: import("./types").OnboardingAction,
  ): Promise<import("./types").OnboardingResponse> {
    const url = `${this.getBaseUrl()}/api/onboarding`;
    const res = await fetch(url, {
      method: "PUT",
      headers: this.getHeaders(),
      body: JSON.stringify(action),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "Failed to update onboarding" }));
      throw new OnboardingApiError(
        err.error || `Failed to update onboarding: ${res.status}`,
        res.status,
      );
    }
    return res.json();
  }

  /** Test an embeddings endpoint; on success the API saves the EMBEDDING_* rows. */
  async testOnboardingMemory(
    body: import("./types").OnboardingMemoryTestRequest,
  ): Promise<import("./types").OnboardingMemoryTestResponse> {
    const url = `${this.getBaseUrl()}/api/onboarding/memory`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "Failed to test embeddings" }));
      throw new Error(err.error || `Failed to test embeddings: ${res.status}`);
    }
    return res.json();
  }

  async startCodexDevice(): Promise<import("./types").CodexDeviceStartResponse> {
    const url = `${this.getBaseUrl()}/api/codex-oauth/device`;
    const res = await fetch(url, { method: "POST", headers: this.getHeaders(), body: "{}" });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "Failed to start Codex sign-in" }));
      throw new Error(err.error || `Failed to start Codex sign-in: ${res.status}`);
    }
    return res.json();
  }

  async pollCodexDevice(flowId: string): Promise<import("./types").CodexDevicePollResponse> {
    const url = `${this.getBaseUrl()}/api/codex-oauth/device/${encodeURIComponent(flowId)}/poll`;
    const res = await fetch(url, { method: "POST", headers: this.getHeaders(), body: "{}" });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "Failed to poll Codex sign-in" }));
      throw new Error(err.error || `Failed to poll Codex sign-in: ${res.status}`);
    }
    return res.json();
  }

  /** The stored ChatGPT accounts (`codex_oauth_<n>` slots), sorted by slot. */
  async fetchCodexAccounts(): Promise<import("./types").CodexAccountsResponse> {
    const url = `${this.getBaseUrl()}/api/codex-oauth/accounts`;
    const res = await fetch(url, { headers: this.getHeaders() });
    return credentialResponse(res, "Could not load the ChatGPT accounts");
  }

  /** Delete one ChatGPT account slot. Returns the accounts that are left. */
  async removeCodexAccount(slot: number): Promise<import("./types").CodexAccountsResponse> {
    const url = `${this.getBaseUrl()}/api/codex-oauth/accounts/${encodeURIComponent(String(slot))}`;
    const res = await fetch(url, { method: "DELETE", headers: this.getHeaders() });
    return credentialResponse(res, "Could not remove the ChatGPT account");
  }

  /** Start an Antigravity Google OAuth flow. */
  async startAntigravityAuth(): Promise<import("./types").AntigravityAuthStartResponse> {
    const url = `${this.getBaseUrl()}/api/antigravity-oauth/auth`;
    const res = await fetch(url, { method: "POST", headers: this.getHeaders(), body: "{}" });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "Failed to start Antigravity sign-in" }));
      throw new Error(err.error || `Failed to start Antigravity sign-in: ${res.status}`);
    }
    return res.json();
  }

  /** Complete an Antigravity Google OAuth flow with the pasted authorization code or URL. */
  async completeAntigravityAuth(
    flowId: string,
    input: string | number,
  ): Promise<import("./types").AntigravityAuthCompleteResponse> {
    const url = `${this.getBaseUrl()}/api/antigravity-oauth/auth/${encodeURIComponent(flowId)}/complete`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(typeof input === "number" ? { plan: input } : { code: input }),
    });
    if (!res.ok) {
      const err = await res
        .json()
        .catch(() => ({ error: "Failed to complete Antigravity sign-in" }));
      throw new Error(err.error || `Failed to complete Antigravity sign-in: ${res.status}`);
    }
    return res.json();
  }

  /** Cancel an in-progress Antigravity Google OAuth flow. */
  async cancelAntigravityAuth(flowId: string): Promise<{ cancelled: boolean }> {
    const url = `${this.getBaseUrl()}/api/antigravity-oauth/auth/${encodeURIComponent(flowId)}`;
    const res = await fetch(url, { method: "DELETE", headers: this.getHeaders() });
    if (!res.ok) return { cancelled: false };
    return res.json();
  }

  /** Start a Grok Build browser sign-in. The API waits for the approval and saves the key. */
  async startGrokBuildAuth(): Promise<import("./types").GrokBuildAuthStartResponse> {
    const url = `${this.getBaseUrl()}/api/grok-build/auth`;
    const res = await fetch(url, { method: "POST", headers: this.getHeaders(), body: "{}" });
    return credentialResponse(res, "Could not start the Grok sign-in");
  }

  async fetchGrokBuildAuth(flowId: string): Promise<import("./types").GrokBuildAuthStatusResponse> {
    const url = `${this.getBaseUrl()}/api/grok-build/auth/${encodeURIComponent(flowId)}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    return credentialResponse(res, "Could not check the Grok sign-in");
  }

  /** `cancelled` is false when the sign-in had already ended or its key was being saved. */
  async cancelGrokBuildAuth(flowId: string): Promise<{ cancelled: boolean }> {
    const url = `${this.getBaseUrl()}/api/grok-build/auth/${encodeURIComponent(flowId)}`;
    const res = await fetch(url, { method: "DELETE", headers: this.getHeaders() });
    return credentialResponse(res, "Could not cancel the Grok sign-in");
  }

  /** The stored Antigravity Google accounts (`antigravity_oauth_<n>` slots), sorted by slot. */
  async fetchAntigravityAccounts(): Promise<import("./types").AntigravityAccountsResponse> {
    const url = `${this.getBaseUrl()}/api/antigravity-oauth/accounts`;
    const res = await fetch(url, { headers: this.getHeaders() });
    return credentialResponse(res, "Could not load the Antigravity accounts");
  }

  /** Delete one Antigravity Google account slot. Returns the accounts that are left. */
  async removeAntigravityAccount(
    slot: number,
  ): Promise<import("./types").AntigravityAccountsResponse> {
    const url = `${this.getBaseUrl()}/api/antigravity-oauth/accounts/${encodeURIComponent(String(slot))}`;
    const res = await fetch(url, { method: "DELETE", headers: this.getHeaders() });
    return credentialResponse(res, "Could not remove the Antigravity account");
  }

  /** The keys of one credential pool var. Only suffixes leave the server. */
  async fetchPoolKeys(key: string): Promise<import("./types").PoolKeysResponse> {
    const url = `${this.getBaseUrl()}/api/config/pool-keys?${new URLSearchParams({ key })}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    return credentialResponse(res, "Could not load the keys");
  }

  /**
   * Check and append keys to a pool (`value` may hold several, comma
   * separated). Throws a `CredentialApiError`: 422 with `checks` when a key
   * is rejected (nothing is saved), 400 or 409 with the server's reason.
   */
  /** `baseUrl` is for the check only: null tests the provider default, undefined the stored URL. */
  async addPoolKeys(
    key: string,
    value: string,
    baseUrl?: string | null,
  ): Promise<import("./types").PoolKeysAddResponse> {
    const url = `${this.getBaseUrl()}/api/config/pool-keys`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify({ key, value, ...(baseUrl !== undefined ? { baseUrl } : {}) }),
    });
    return credentialResponse(res, "Could not add the key");
  }

  /**
   * Remove the pool member at `index`. The server checks `suffix` against
   * that member and answers 409 when the list changed under the caller.
   */
  async removePoolKey(args: {
    key: string;
    index: number;
    suffix: string;
  }): Promise<import("./types").PoolKeysResponse> {
    const params = new URLSearchParams({
      key: args.key,
      index: String(args.index),
      suffix: args.suffix,
    });
    const url = `${this.getBaseUrl()}/api/config/pool-keys?${params}`;
    const res = await fetch(url, { method: "DELETE", headers: this.getHeaders() });
    return credentialResponse(res, "Could not remove the key");
  }

  /** Live harness switch for one agent (worker reconciles within ~10s). */
  async setAgentHarnessProvider(
    id: string,
    harnessProvider: import("./types").ProviderName,
  ): Promise<void> {
    const url = `${this.getBaseUrl()}/api/agents/${encodeURIComponent(id)}/harness-provider`;
    const res = await fetch(url, {
      method: "PATCH",
      headers: this.getHeaders(),
      body: JSON.stringify({ harness_provider: harnessProvider }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "Failed to switch harness" }));
      throw new Error(err.error || `Failed to switch harness: ${res.status}`);
    }
  }

  /** Slack app manifest pre-filled with the swarm name. */
  async fetchSlackManifest(name: string): Promise<Record<string, unknown>> {
    const url = `${this.getBaseUrl()}/api/integrations/slack/manifest?name=${encodeURIComponent(name)}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch Slack manifest: ${res.status}`);
    return res.json();
  }

  /** The Slack app's own avatar (null when Slack is off or the lookup failed). */
  async fetchSlackAppIcon(): Promise<{ imageUrl: string | null }> {
    const res = await fetch(`${this.getBaseUrl()}/api/integrations/slack/app-icon`, {
      headers: this.getHeaders(),
    });
    if (!res.ok) throw new Error(`Failed to fetch the Slack app icon: ${res.status}`);
    return res.json();
  }

  async submitFeedback(endpoint: string, data: FeedbackInput): Promise<void> {
    let parsedEndpoint: URL;
    try {
      parsedEndpoint = new URL(endpoint);
    } catch {
      throw new Error("Invalid feedback endpoint");
    }

    if (parsedEndpoint.username || parsedEndpoint.password) {
      throw new Error("Invalid feedback endpoint");
    }

    const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
    if (
      parsedEndpoint.protocol !== "https:" &&
      !(parsedEndpoint.protocol === "http:" && loopbackHosts.has(parsedEndpoint.hostname))
    ) {
      throw new Error("Invalid feedback endpoint");
    }

    // The proxy rejects a profile value its catalog does not list yet: leave it out.
    const body = JSON.stringify({
      ...data,
      use_case: reportedUseCase(data.use_case),
      user_function: reportedUserFunction(data.user_function),
    });
    let response: Response;

    try {
      response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
    } catch {
      // Arbitrary self-hosted origins are not allowlisted by the shared proxy.
      // Their preflight is blocked before the POST, so retain the simple opaque
      // request as a fire-and-forget fallback.
      await fetch(endpoint, {
        method: "POST",
        mode: "no-cors",
        headers: { "Content-Type": "text/plain;charset=UTF-8" },
        body,
      });
      return;
    }

    if (!response.ok) throw new Error(`Failed to submit feedback: ${response.status}`);
  }

  async testConnection(
    provider: import("./types").ProviderName,
  ): Promise<import("./types").TestConnectionResponse> {
    const url = `${this.getBaseUrl()}/status/test-connection`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify({ provider }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "Failed to test connection" }));
      throw new Error(err.error || `Failed to test connection: ${res.status}`);
    }
    return res.json();
  }

  /**
   * Invite an agent-fs user (by email) into the swarm's shared org and drive.
   * The API runs the invite with its own bootstrap key. Only the email is sent.
   */
  async inviteAgentFsMember(data: {
    email: string;
    role: "viewer" | "editor" | "admin";
  }): Promise<{ orgId: string; invited: boolean; status?: string; token?: string }> {
    const url = `${this.getBaseUrl()}/api/fs/members/invite`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(data),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `Failed to invite agent-fs member: ${res.status}`);
    }
    return res.json();
  }

  /** The current user's agent-fs account (`GET /api/fs/me`). */
  async fsMe(): Promise<FsMeResponse> {
    const url = `${this.getBaseUrl()}/api/fs/me`;
    const res = await fetch(url, { headers: this.getHeaders(), cache: "no-store" });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new FsApiError(
        err.error || `Failed to load the files account: ${res.status}`,
        res.status,
      );
    }
    return res.json();
  }

  /**
   * Mint a named agent-fs key for this browser (`POST /api/fs/keys`). The API
   * returns the key once and never stores it.
   */
  async mintFsKey(label: string): Promise<MintedFsKey> {
    const url = `${this.getBaseUrl()}/api/fs/keys`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify({ label }),
      cache: "no-store",
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new FsApiError(err.error || `Failed to create a files key: ${res.status}`, res.status);
    }
    return res.json();
  }

  /**
   * "Continue with your swarm": mint a named agent-fs key for the current user
   * and get `returnTo` back with the key in its fragment. The API allows only
   * the live agent-fs app as `returnTo`.
   */
  async fsContinue(data: { returnTo: string }): Promise<{ redirectUrl: string }> {
    const res = await fetch(`${this.getBaseUrl()}/api/fs/continue`, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(data),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new FsApiError(err.error || `Failed to continue: ${res.status}`, res.status);
    }
    return res.json();
  }

  /**
   * Comb "Send to swarm": one lead task for these agent-fs comments. The
   * server reads each comment again and skips any that are resolved,
   * replies, or already sent.
   */
  async sendCombReviewBatch(data: CombReviewBatchInput): Promise<CombReviewBatchResult> {
    const url = `${this.getBaseUrl()}/api/comb/review-batches`;
    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: this.getHeaders(),
        body: JSON.stringify(data),
      });
    } catch {
      // No answer at all (offline, DNS, CORS): status 0.
      throw new CombSendError("Cannot reach the swarm API", 0);
    }
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new CombSendError(
        err.error || `Failed to send comments to the swarm: ${res.status}`,
        res.status,
        Array.isArray(err.skipped) ? err.skipped : [],
      );
    }
    return res.json();
  }

  async fetchSessionCosts(filters?: {
    agentId?: string;
    taskId?: string;
    startDate?: string;
    endDate?: string;
    limit?: number;
  }): Promise<SessionCostsResponse> {
    const params = new URLSearchParams();
    if (filters?.agentId) params.set("agentId", filters.agentId);
    if (filters?.taskId) params.set("taskId", filters.taskId);
    if (filters?.startDate) params.set("startDate", filters.startDate);
    if (filters?.endDate) params.set("endDate", filters.endDate);
    if (filters?.limit) params.set("limit", String(filters.limit));
    const queryString = params.toString();
    const url = `${this.getBaseUrl()}/api/session-costs${queryString ? `?${queryString}` : ""}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch session costs: ${res.status}`);
    return res.json();
  }

  async fetchUsageSummary(filters?: {
    startDate?: string;
    endDate?: string;
    agentId?: string;
    userId?: string;
    groupBy?: "day" | "agent" | "both" | "user";
  }): Promise<UsageSummaryResponse> {
    const params = new URLSearchParams();
    if (filters?.startDate) params.set("startDate", filters.startDate);
    if (filters?.endDate) params.set("endDate", filters.endDate);
    if (filters?.agentId) params.set("agentId", filters.agentId);
    if (filters?.userId) params.set("userId", filters.userId);
    if (filters?.groupBy) params.set("groupBy", filters.groupBy);
    const queryString = params.toString();
    const url = `${this.getBaseUrl()}/api/session-costs/summary${queryString ? `?${queryString}` : ""}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch usage summary: ${res.status}`);
    return res.json();
  }

  async fetchDashboardCosts(): Promise<DashboardCostResponse> {
    const url = `${this.getBaseUrl()}/api/session-costs/dashboard`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch dashboard costs: ${res.status}`);
    return res.json();
  }

  async fetchAttributionByPerson(filters?: {
    startDate?: string;
    endDate?: string;
  }): Promise<AttributionByPersonResponse> {
    const params = new URLSearchParams();
    if (filters?.startDate) params.set("startDate", filters.startDate);
    if (filters?.endDate) params.set("endDate", filters.endDate);
    const queryString = params.toString();
    const url = `${this.getBaseUrl()}/api/attribution/by-person${queryString ? `?${queryString}` : ""}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch attribution by person: ${res.status}`);
    return res.json();
  }

  async fetchScheduledTasks(filters?: {
    enabled?: boolean;
    name?: string;
    key?: string;
    keyPrefix?: string;
    targetType?: ScheduledTask["targetType"];
    workflowId?: string;
    scriptName?: string;
  }): Promise<ScheduledTasksResponse> {
    const params = new URLSearchParams();
    if (filters?.enabled !== undefined) params.set("enabled", String(filters.enabled));
    if (filters?.name) params.set("name", filters.name);
    if (filters?.key) params.set("key", filters.key);
    if (filters?.keyPrefix) params.set("keyPrefix", filters.keyPrefix);
    if (filters?.targetType) params.set("targetType", filters.targetType);
    if (filters?.workflowId) params.set("workflowId", filters.workflowId);
    if (filters?.scriptName) params.set("scriptName", filters.scriptName);
    const usesAssetNamespaceFilter = !!(filters?.key || filters?.keyPrefix);
    // List views never render the full template; ask for the slim row.
    params.set("fields", usesAssetNamespaceFilter ? "full" : "slim");
    const queryString = params.toString();
    const route = usesAssetNamespaceFilter ? "/api/schedules" : "/api/scheduled-tasks";
    const url = `${this.getBaseUrl()}${route}${queryString ? `?${queryString}` : ""}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch scheduled tasks: ${res.status}`);
    if (usesAssetNamespaceFilter) {
      const body = (await res.json()) as { schedules: ScheduledTask[] };
      return { scheduledTasks: body.schedules };
    }
    return res.json();
  }

  async fetchSchedule(id: string): Promise<ScheduledTask> {
    const url = `${this.getBaseUrl()}/api/schedules/${id}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch schedule: ${res.status}`);
    return res.json();
  }

  async createSchedule(data: {
    key?: string;
    name: string;
    taskTemplate?: string;
    targetType?: ScheduledTask["targetType"];
    workflowId?: string;
    scriptName?: string;
    scriptArgs?: Record<string, unknown>;
    cronExpression?: string;
    intervalMs?: number;
    description?: string;
    taskType?: string;
    tags?: string[];
    priority?: number;
    targetAgentId?: string;
    timezone?: string;
    model?: string;
    modelTier?: string;
    profile?: string;
    modelGroup?: string;
    enabled?: boolean;
  }): Promise<ScheduledTask> {
    const url = `${this.getBaseUrl()}/api/schedules`;
    const res = await fetch(url, {
      method: "POST",
      headers: { ...this.getHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify(data),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || `Failed to create schedule: ${res.status}`);
    }
    return res.json();
  }

  async updateSchedule(id: string, data: Partial<ScheduledTask>): Promise<ScheduledTask> {
    const url = `${this.getBaseUrl()}/api/schedules/${id}`;
    const res = await fetch(url, {
      method: "PUT",
      headers: { ...this.getHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify(data),
    });
    if (!res.ok) throw await assetWriteError(res, "Failed to update schedule");
    return res.json();
  }

  async deleteSchedule(id: string): Promise<{ success: boolean }> {
    const url = `${this.getBaseUrl()}/api/schedules/${id}`;
    const res = await fetch(url, { method: "DELETE", headers: this.getHeaders() });
    if (!res.ok) throw await assetWriteError(res, "Failed to delete schedule");
    return res.json();
  }

  async runScheduleNow(id: string): Promise<{ schedule: ScheduledTask; task: TaskWithLogs }> {
    const url = `${this.getBaseUrl()}/api/schedules/${id}/run`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || `Failed to run schedule: ${res.status}`);
    }
    return res.json();
  }

  async fetchConfigs(filters?: {
    scope?: string;
    scopeId?: string;
    includeSecrets?: boolean;
  }): Promise<SwarmConfigsResponse> {
    const params = new URLSearchParams();
    if (filters?.scope) params.set("scope", filters.scope);
    if (filters?.scopeId) params.set("scopeId", filters.scopeId);
    if (filters?.includeSecrets) params.set("includeSecrets", "true");
    const queryString = params.toString();
    const url = `${this.getBaseUrl()}/api/config${queryString ? `?${queryString}` : ""}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch configs: ${res.status}`);
    return res.json();
  }

  async fetchResolvedConfig(params?: {
    agentId?: string;
    repoId?: string;
    includeSecrets?: boolean;
  }): Promise<SwarmConfigsResponse> {
    const searchParams = new URLSearchParams();
    if (params?.agentId) searchParams.set("agentId", params.agentId);
    if (params?.repoId) searchParams.set("repoId", params.repoId);
    if (params?.includeSecrets) searchParams.set("includeSecrets", "true");
    const queryString = searchParams.toString();
    const url = `${this.getBaseUrl()}/api/config/resolved${queryString ? `?${queryString}` : ""}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch resolved config: ${res.status}`);
    return res.json();
  }

  async upsertConfig(data: {
    scope: string;
    scopeId?: string | null;
    key: string;
    value: string;
    isSecret?: boolean;
    envPath?: string | null;
    description?: string | null;
    exportToEnv?: boolean;
  }): Promise<SwarmConfig> {
    const url = `${this.getBaseUrl()}/api/config?includeSecrets=true`;
    const cleaned = Object.fromEntries(Object.entries(data).filter(([_, v]) => v !== null));
    const res = await fetch(url, {
      method: "PUT",
      headers: this.getHeaders(),
      body: JSON.stringify(cleaned),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to upsert config" }));
      throw new Error(error.error || `Failed to upsert config: ${res.status}`);
    }
    return res.json();
  }

  async deleteConfig(id: string): Promise<{ success: boolean }> {
    const url = `${this.getBaseUrl()}/api/config/${id}`;
    const res = await fetch(url, { method: "DELETE", headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to delete config: ${res.status}`);
    return res.json();
  }

  async fetchRepo(id: string): Promise<SwarmRepo> {
    const url = `${this.getBaseUrl()}/api/repos/${id}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch repo: ${res.status}`);
    return res.json();
  }

  async fetchRepos(filters?: { autoClone?: boolean }): Promise<SwarmReposResponse> {
    const params = new URLSearchParams();
    if (filters?.autoClone !== undefined) params.set("autoClone", String(filters.autoClone));
    const queryString = params.toString();
    const url = `${this.getBaseUrl()}/api/repos${queryString ? `?${queryString}` : ""}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch repos: ${res.status}`);
    return res.json();
  }

  async createRepo(data: {
    url: string;
    name: string;
    clonePath?: string;
    defaultBranch?: string;
    autoClone?: boolean;
    hooks?: import("./types").RepoHooks;
  }): Promise<SwarmRepo> {
    const url = `${this.getBaseUrl()}/api/repos`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(data),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to create repo" }));
      throw new Error(error.error || `Failed to create repo: ${res.status}`);
    }
    return res.json();
  }

  async updateRepo(
    id: string,
    data: Partial<{
      url: string;
      name: string;
      clonePath: string;
      defaultBranch: string;
      autoClone: boolean;
      hooks: import("./types").RepoHooks | null;
      guidelines: import("./types").RepoGuidelines | null;
    }>,
  ): Promise<SwarmRepo> {
    const url = `${this.getBaseUrl()}/api/repos/${id}`;
    const res = await fetch(url, {
      method: "PUT",
      headers: this.getHeaders(),
      body: JSON.stringify(data),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to update repo" }));
      throw new Error(error.error || `Failed to update repo: ${res.status}`);
    }
    return res.json();
  }

  async deleteRepo(id: string): Promise<{ success: boolean }> {
    const url = `${this.getBaseUrl()}/api/repos/${id}`;
    const res = await fetch(url, { method: "DELETE", headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to delete repo: ${res.status}`);
    return res.json();
  }
  // Workflows
  async fetchWorkflows(filters?: {
    key?: string;
    keyPrefix?: string;
    scheduleId?: string;
  }): Promise<WorkflowsResponse> {
    const params = new URLSearchParams();
    if (filters?.key) params.set("key", filters.key);
    if (filters?.keyPrefix) params.set("keyPrefix", filters.keyPrefix);
    if (filters?.scheduleId) params.set("scheduleId", filters.scheduleId);
    const qs = params.toString();
    const url = `${this.getBaseUrl()}/api/workflows${qs ? `?${qs}` : ""}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch workflows: ${res.status}`);
    // List endpoint returns slim rows (no `definition` — just `nodeCount`).
    // Fetch a single workflow via `fetchWorkflow(id)` for the full DAG.
    const workflows = (await res.json()) as WorkflowSummary[];
    return { workflows };
  }

  async fetchWorkflow(id: string): Promise<Workflow> {
    const url = `${this.getBaseUrl()}/api/workflows/${id}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch workflow: ${res.status}`);
    const data = await res.json();
    // API returns { ...workflow, edges } with edges at top level.
    // Nest edges into definition for UI convenience.
    if (data.edges && !data.definition.edges) {
      data.definition.edges = data.edges;
    }
    // Ensure edges array exists even if not returned
    if (!data.definition.edges) {
      data.definition.edges = [];
    }
    return data as Workflow;
  }

  async updateWorkflow(
    id: string,
    data: Partial<
      Pick<Workflow, "key" | "name" | "description" | "enabled"> & {
        params: Record<string, unknown>;
        // null = clear, object = set/replace, undefined/omitted = unchanged.
        triggerSchema: Record<string, unknown> | null;
      }
    >,
  ): Promise<Workflow> {
    const url = `${this.getBaseUrl()}/api/workflows/${id}`;
    const res = await fetch(url, {
      method: "PUT",
      headers: this.getHeaders(),
      body: JSON.stringify(data),
    });
    if (!res.ok) throw await assetWriteError(res, "Failed to update workflow");
    return res.json();
  }

  async deleteWorkflow(id: string): Promise<void> {
    const url = `${this.getBaseUrl()}/api/workflows/${id}`;
    const res = await fetch(url, { method: "DELETE", headers: this.getHeaders() });
    if (!res.ok) throw await assetWriteError(res, "Failed to delete workflow");
  }

  async triggerWorkflow(
    id: string,
    triggerData?: Record<string, unknown>,
  ): Promise<{ runId: string }> {
    const url = `${this.getBaseUrl()}/api/workflows/${id}/trigger`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      // Send the payload directly as the body. The engine treats the raw body
      // as triggerData; wrapping in `{ triggerData }` would break schema
      // validation against any non-trivial schema.
      body: JSON.stringify(triggerData ?? {}),
    });
    if (!res.ok) {
      await throwTriggerSchemaErrorIfMatch(res, "Failed to trigger workflow");
    }
    return res.json();
  }

  /**
   * Dry-run validation: validate `triggerData` against the workflow's
   * `triggerSchema` without creating a run. Returns void on success, throws
   * `TriggerSchemaApiError` on validation failure.
   */
  async validateTriggerData(id: string, triggerData: unknown): Promise<void> {
    const url = `${this.getBaseUrl()}/api/workflows/${id}/trigger/validate`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(triggerData ?? {}),
    });
    if (!res.ok) {
      await throwTriggerSchemaErrorIfMatch(res, "Failed to validate trigger payload");
    }
  }

  async fetchWorkflowRuns(
    workflowId: string,
    options: {
      limit?: number;
      offset?: number;
      scheduleId?: string;
      status?: WorkflowRunStatus;
    } = {},
  ): Promise<WorkflowRunsPage> {
    const query = new URLSearchParams();
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.offset !== undefined) query.set("offset", String(options.offset));
    if (options.scheduleId) query.set("scheduleId", options.scheduleId);
    if (options.status) query.set("status", options.status);
    const qs = query.size > 0 ? `?${query}` : "";
    const url = `${this.getBaseUrl()}/api/workflows/${workflowId}/runs${qs}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch workflow runs: ${res.status}`);
    return res.json();
  }

  /**
   * Fetch schedule-filtered runs across multiple workflows bound to the same
   * schedule, returning merged runs sorted newest-first alongside the summed total.
   */
  async fetchMultiWorkflowRuns(
    workflowIds: string[],
    options: { scheduleId: string; limit: number },
  ): Promise<{ runs: WorkflowRunSummary[]; total: number; capped: boolean }> {
    if (workflowIds.length === 0) return { runs: [], total: 0, capped: false };
    const results: WorkflowRunsPage[] = [];
    let next = 0;
    let failed = false;
    const worker = async () => {
      while (!failed && next < workflowIds.length) {
        const i = next++;
        try {
          results[i] = await this.fetchWorkflowRuns(workflowIds[i], {
            limit: options.limit,
            offset: 0,
            scheduleId: options.scheduleId,
          });
        } catch (err) {
          failed = true;
          throw err;
        }
      }
    };
    const concurrency = Math.min(ALL_WORKFLOW_RUNS_CONCURRENCY, workflowIds.length);
    const settled = await Promise.allSettled(Array.from({ length: concurrency }, worker));
    const rejected = settled.find((result) => result.status === "rejected");
    if (rejected) throw rejected.reason;

    const runs = results.flatMap((result) => result.runs);
    const total = results.reduce((sum, result) => sum + result.page.total, 0);
    const capped = results.some((result) => result.page.hasMore);
    runs.sort((a, b) => {
      const diff = new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime();
      return diff !== 0 ? diff : b.id.localeCompare(a.id);
    });
    return { runs, total, capped };
  }

  /**
   * The newest `perWorkflowLimit` runs of every workflow, merged newest first.
   * `capped` is true when some workflow has older runs than the ones returned.
   */
  async fetchAllWorkflowRuns(
    perWorkflowLimit = ALL_WORKFLOW_RUNS_PER_WORKFLOW,
  ): Promise<{ runs: WorkflowRunSummary[]; capped: boolean }> {
    const { workflows } = await this.fetchWorkflows();
    // A few reads in flight at once, not one per workflow: a swarm has 100+ workflows.
    const results: Awaited<ReturnType<ApiClient["fetchWorkflowRuns"]>>[] = [];
    let next = 0;
    let failed = false;
    const worker = async () => {
      // After a failure no worker starts another read: the query is already lost.
      while (!failed && next < workflows.length) {
        const i = next++;
        try {
          results[i] = await this.fetchWorkflowRuns(workflows[i].id, { limit: perWorkflowLimit });
        } catch (err) {
          failed = true;
          throw err;
        }
      }
    };
    // Reject only once the reads in flight settle, so a retry never overlaps them.
    const settled = await Promise.allSettled(
      Array.from({ length: Math.min(ALL_WORKFLOW_RUNS_CONCURRENCY, workflows.length) }, worker),
    );
    const rejected = settled.find((result) => result.status === "rejected");
    if (rejected) throw rejected.reason;
    const runs = results.flatMap((result) => result.runs);
    const capped = results.some((result) => result.page.hasMore);
    runs.sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime());
    return { runs, capped };
  }

  async fetchWorkflowRun(id: string): Promise<WorkflowRunWithSteps> {
    return this.fetchWorkflowRunDetail<WorkflowRun, WorkflowRunStep>(id, "");
  }

  /** The run without its `context` and its steps without `input`, for views that show statuses. */
  async fetchWorkflowRunSlim(id: string): Promise<WorkflowRunSlimWithSteps> {
    return this.fetchWorkflowRunDetail<WorkflowRunSummary, WorkflowRunStepSlim>(id, "?fields=slim");
  }

  private async fetchWorkflowRunDetail<Run, Step>(
    id: string,
    query: string,
  ): Promise<Run & { steps: Step[]; parent?: WorkflowRunParent }> {
    const url = `${this.getBaseUrl()}/api/workflow-runs/${id}${query}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch workflow run: ${res.status}`);
    const data = (await res.json()) as { run: Run; steps: Step[]; parent?: WorkflowRunParent };
    // Reshape { run, steps, parent } into one object
    return { ...data.run, steps: data.steps, parent: data.parent };
  }

  async fetchWorkflowVersions(workflowId: string): Promise<WorkflowVersion[]> {
    const url = `${this.getBaseUrl()}/api/workflows/${workflowId}/versions`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch workflow versions: ${res.status}`);
    const data = (await res.json()) as { versions: WorkflowVersion[] };
    return data.versions;
  }

  async retryWorkflowRun(id: string): Promise<{ success: boolean }> {
    const url = `${this.getBaseUrl()}/api/workflow-runs/${id}/retry`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
    });
    if (!res.ok) throw new Error(`Failed to retry workflow run: ${res.status}`);
    return res.json();
  }

  async fetchScriptRuns(filters?: {
    status?: ScriptRunStatus | "all";
    agentId?: string;
    scriptName?: string;
    objectScriptId?: string;
    objectId?: string;
    scheduleId?: string;
    limit?: number;
    offset?: number;
  }): Promise<ScriptRunsResponse> {
    const params = new URLSearchParams();
    if (filters?.status && filters.status !== "all") params.set("status", filters.status);
    if (filters?.agentId) params.set("agentId", filters.agentId);
    if (filters?.scriptName) params.set("scriptName", filters.scriptName);
    if (filters?.objectScriptId) params.set("objectScriptId", filters.objectScriptId);
    if (filters?.objectId) params.set("objectId", filters.objectId);
    if (filters?.scheduleId) params.set("scheduleId", filters.scheduleId);
    if (filters?.limit) params.set("limit", String(filters.limit));
    if (filters?.offset) params.set("offset", String(filters.offset));
    const suffix = params.toString() ? `?${params.toString()}` : "";
    const url = `${this.getBaseUrl()}/api/script-runs${suffix}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch script runs: ${res.status}`);
    return res.json();
  }

  async fetchScriptRun(id: string): Promise<ScriptRunWithJournal> {
    const url = `${this.getBaseUrl()}/api/script-runs/${id}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch script run: ${res.status}`);
    return res.json();
  }

  // Saved scripts catalog — dashboard reads (API-key auth, no X-Agent-ID; see src/http/scripts.ts)

  async fetchScripts(filters?: {
    scope?: ScriptScope | "all";
    includeScratch?: boolean;
  }): Promise<ScriptsResponse> {
    const params = new URLSearchParams();
    if (filters?.scope && filters.scope !== "all") params.set("scope", filters.scope);
    // Backend defaults to excluding scratch — only send the flag when opting in.
    if (filters?.includeScratch) params.set("includeScratch", "true");
    const suffix = params.toString() ? `?${params.toString()}` : "";
    const url = `${this.getBaseUrl()}/api/scripts${suffix}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch scripts: ${res.status}`);
    return res.json();
  }

  async fetchScript(id: string): Promise<ScriptDetail> {
    const url = `${this.getBaseUrl()}/api/scripts/${id}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch script: ${res.status}`);
    const data = (await res.json()) as { script: ScriptDetail };
    return data.script;
  }

  /**
   * Objects of a durable script, read from its KV namespace. This is the one
   * place that knows the storage layout: `state/<id>` holds
   * `{ codeVersion, stateVersion, state }` and `lease/<id>` exists during a call.
   */
  async fetchDurableObjects(
    scriptId: string,
  ): Promise<{ objects: DurableObjectEntry[]; total: number }> {
    const namespace = encodeURIComponent(`durable:${scriptId}`);
    const list = async (prefix: string) => {
      const params = new URLSearchParams({ prefix, limit: "1000" });
      const res = await fetch(`${this.getBaseUrl()}/api/kv/_/${namespace}?${params}`, {
        headers: this.getHeaders(),
      });
      if (!res.ok) throw new Error(`Failed to fetch objects: ${res.status}`);
      return (await res.json()) as {
        entries: { key: string; value: unknown; expiresAt: number | null; updatedAt: number }[];
        total: number;
      };
    };
    // One page only: each state can be up to 2 MiB, so `total` tells the tab
    // when the list is cut instead of paging through every object.
    const [states, leases] = await Promise.all([list("state/"), list("lease/")]);
    const busy = new Set(leases.entries.map((entry) => entry.key.slice("lease/".length)));
    const objects = states.entries.map((entry) => {
      const id = entry.key.slice("state/".length);
      const value = (entry.value ?? {}) as {
        codeVersion?: unknown;
        stateVersion?: unknown;
        state?: unknown;
      };
      return {
        id,
        codeVersion: typeof value.codeVersion === "number" ? value.codeVersion : null,
        stateVersion: typeof value.stateVersion === "number" ? value.stateVersion : null,
        state: value.state,
        updatedAt: entry.updatedAt,
        expiresAt: entry.expiresAt,
        busy: busy.has(id),
      };
    });
    return { objects, total: states.total };
  }

  async fetchScriptVersions(id: string): Promise<ScriptVersion[]> {
    const url = `${this.getBaseUrl()}/api/scripts/${id}/versions`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch script versions: ${res.status}`);
    const data = (await res.json()) as { versions: ScriptVersion[] };
    return data.versions;
  }

  async fetchScriptTypeDefs(): Promise<ScriptTypeDefs> {
    const url = `${this.getBaseUrl()}/api/scripts/type-defs`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch script type defs: ${res.status}`);
    return res.json();
  }

  async runInlineScript(data: {
    source: string;
    intent: string;
    agentId: string;
  }): Promise<ScriptRunInlineResult> {
    const url = `${this.getBaseUrl()}/api/scripts/run`;
    const res = await fetch(url, {
      method: "POST",
      headers: { ...this.getHeaders(), "X-Agent-ID": data.agentId },
      body: JSON.stringify({ source: data.source, intent: data.intent }),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to run script" }));
      throw new Error(error.error || `Failed to run script: ${res.status}`);
    }
    return res.json();
  }

  async upsertScript(data: {
    name: string;
    source: string;
    description?: string;
    intent?: string;
    agentId: string;
  }): Promise<{ name: string; version: number; contentDeduped: boolean }> {
    const url = `${this.getBaseUrl()}/api/scripts/upsert`;
    const res = await fetch(url, {
      method: "POST",
      headers: { ...this.getHeaders(), "X-Agent-ID": data.agentId },
      body: JSON.stringify({
        name: data.name,
        source: data.source,
        description: data.description ?? "",
        intent: data.intent ?? "",
      }),
    });
    if (!res.ok) {
      const error = (await res.json().catch(() => ({}))) as {
        error?: string;
        code?: string;
        diagnostics?: string[];
      };
      if (res.status === 409 && error.code === "managed_by_extension") {
        throw new ManagedAssetError(
          error as unknown as ConstructorParameters<typeof ManagedAssetError>[0],
        );
      }
      const detail = error.diagnostics?.length ? `: ${error.diagnostics.join("; ")}` : "";
      throw new Error(`${error.error || `Failed to save script (${res.status})`}${detail}`);
    }
    return res.json();
  }

  // ── Extensions ──

  /**
   * Detach an asset from the extension that manages it. The asset becomes the
   * user's: every field is editable, and extension upgrades skip it.
   */
  async detachAsset(kind: ExtensionAssetKind, id: string): Promise<AssetDetachResult> {
    const url = `${this.getBaseUrl()}/api/assets/${encodeURIComponent(kind)}/${encodeURIComponent(id)}/detach`;
    const res = await fetch(url, { method: "POST", headers: this.getHeaders() });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: unknown };
      throw new Error(
        typeof body.error === "string" && body.error
          ? body.error
          : `Failed to detach the ${kind}: ${res.status}`,
      );
    }
    return (await res.json()) as AssetDetachResult;
  }

  async fetchExtensions(): Promise<Extension[]> {
    const url = `${this.getBaseUrl()}/api/extensions`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch extensions: ${res.status}`);
    const data = (await res.json()) as { extensions: Extension[] };
    return data.extensions;
  }

  async fetchExtension(id: string): Promise<ExtensionBundle> {
    const url = `${this.getBaseUrl()}/api/extensions/${encodeURIComponent(id)}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch extension: ${res.status}`);
    return res.json();
  }

  async fetchExtensionVersions(id: string): Promise<ExtensionVersion[]> {
    const url = `${this.getBaseUrl()}/api/extensions/${encodeURIComponent(id)}/versions`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch extension versions: ${res.status}`);
    const data = (await res.json()) as { versions: ExtensionVersion[] };
    return data.versions;
  }

  async fetchExtensionRuns(id: string, limit = 50): Promise<ExtensionRun[]> {
    const url = `${this.getBaseUrl()}/api/extensions/${encodeURIComponent(id)}/runs?limit=${limit}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch extension runs: ${res.status}`);
    const data = (await res.json()) as { runs: ExtensionRun[] };
    return data.runs;
  }

  /** `swarm-extension.d.ts` for the Monaco editor. Served as plain text, not JSON. */
  async fetchExtensionTypeDefs(): Promise<string> {
    const url = `${this.getBaseUrl()}/api/extensions/type-defs`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch extension type defs: ${res.status}`);
    return res.text();
  }

  /** Predefined bundles (`templates/extensions/`) with their installed state. */
  async fetchExtensionCatalog(): Promise<ExtensionCatalogItem[]> {
    const url = `${this.getBaseUrl()}/api/extensions/catalog`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch extension catalog: ${res.status}`);
    const data = (await res.json()) as { extensions: ExtensionCatalogItem[] };
    return data.extensions;
  }

  /** The extensions of the remote registry. */
  async fetchExtensionRegistry(): Promise<ExtensionRegistryList> {
    const url = `${this.getBaseUrl()}/api/extensions/registry`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch the extension registry: ${res.status}`);
    return res.json();
  }

  /** One extension of the remote registry, or null when the registry does not have it. */
  async fetchRegistryExtension(name: string): Promise<ExtensionRegistryDetail | null> {
    const url = `${this.getBaseUrl()}/api/extensions/registry/${encodeURIComponent(name)}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    // 400: the text is not a valid extension name.
    if (res.status === 404 || res.status === 400) return null;
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { message?: string };
      throw new Error(err.message || `Failed to fetch the extension: ${res.status}`);
    }
    return res.json();
  }

  /** The files that an install of this registry version stores. */
  async fetchRegistryExtensionContent({
    name,
    version,
    contentHash,
  }: NonNullable<ExtensionInstallSource["registry"]>): Promise<ExtensionContent> {
    const query = new URLSearchParams({ contentHash });
    const url = `${this.getBaseUrl()}/api/extensions/registry/${encodeURIComponent(name)}/versions/${encodeURIComponent(version)}?${query}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { message?: string };
      throw new Error(err.message || `The server answered ${res.status}.`);
    }
    return res.json();
  }

  /** Install (or stage a new version of) a catalog template or a registry extension. */
  async installExtension(input: ExtensionInstallInput): Promise<ExtensionInstallResult> {
    const url = `${this.getBaseUrl()}/api/extensions/install`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(input),
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as {
        error?: string;
        message?: string;
        diagnostics?: string[];
      };
      const message =
        err.error === "extension_validation_failed"
          ? "Extension validation failed"
          : err.message || err.error || `Failed to install extension (${res.status})`;
      throw new ExtensionInstallError(message, err.diagnostics ?? []);
    }
    return res.json();
  }

  async deleteExtension(id: string): Promise<ExtensionDeleteResult> {
    const url = `${this.getBaseUrl()}/api/extensions/${encodeURIComponent(id)}`;
    const res = await fetch(url, { method: "DELETE", headers: this.getHeaders() });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
      throw new Error(err.message || err.error || `Failed to delete extension (${res.status})`);
    }
    return res.json();
  }

  async patchExtension(id: string, input: ExtensionPatchInput): Promise<Extension> {
    const url = `${this.getBaseUrl()}/api/extensions/${encodeURIComponent(id)}`;
    const res = await fetch(url, {
      method: "PATCH",
      headers: this.getHeaders(),
      body: JSON.stringify(input),
    });
    return extractExtension(res, "Failed to update extension");
  }

  async enableExtension(id: string): Promise<Extension> {
    const url = `${this.getBaseUrl()}/api/extensions/${encodeURIComponent(id)}/enable`;
    const res = await fetch(url, { method: "POST", headers: this.getHeaders() });
    return extractExtension(res, "Failed to enable extension");
  }

  async runExtensionSetup(id: string): Promise<void> {
    const url = `${this.getBaseUrl()}/api/extensions/${encodeURIComponent(id)}/setup/run`;
    const res = await fetch(url, { method: "POST", headers: this.getHeaders() });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(body.error || `Failed to run the setup (${res.status})`);
    }
  }

  async disableExtension(id: string): Promise<Extension> {
    const url = `${this.getBaseUrl()}/api/extensions/${encodeURIComponent(id)}/disable`;
    const res = await fetch(url, { method: "POST", headers: this.getHeaders() });
    return extractExtension(res, "Failed to disable extension");
  }

  /**
   * Activate a stored version. An admin's activation grants what its code uses
   * in the same step (`autoGranted`). A version that would still run as the
   * extension without grants for operations its code uses throws
   * `RuntimeGrantsMissingError`, unless `force` is set.
   */
  async activateExtensionVersion(
    id: string,
    version: number,
    force = false,
  ): Promise<ExtensionActivateResult> {
    const url = `${this.getBaseUrl()}/api/extensions/${encodeURIComponent(id)}/activate-version`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(force ? { version, force: true } : { version }),
    });
    if (res.status === 409) {
      const body = (await res
        .clone()
        .json()
        .catch(() => ({}))) as {
        error?: string;
        message?: string;
        version?: number;
        operations?: string[];
        granted?: string[];
        ungranted?: string[];
      };
      if (body.error === "runtime_grants_missing") {
        throw new RuntimeGrantsMissingError(
          body.message ?? "The version needs runtime grants",
          body.version ?? version,
          body.operations ?? [],
          body.granted ?? [],
          body.ungranted ?? [],
        );
      }
    }
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(body.error || `Failed to activate extension version (${res.status})`);
    }
    return (await res.json()) as ExtensionActivateResult;
  }

  /**
   * Add and remove runtime grants of one stored version (admin only). The server changes only
   * the named operations, under the extension row lock: a grant that another admin set or
   * revoked meanwhile stays as it is.
   */
  async changeExtensionRuntimeGrants(
    id: string,
    input: ExtensionRuntimeGrantsChange,
  ): Promise<ExtensionRuntimeGrants> {
    const url = `${this.getBaseUrl()}/api/extensions/${encodeURIComponent(id)}/runtime-grants`;
    const res = await fetch(url, {
      method: "PATCH",
      headers: this.getHeaders(),
      body: JSON.stringify(input),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(body.error || `Failed to save runtime grants (${res.status})`);
    }
    return (await res.json()) as ExtensionRuntimeGrants;
  }

  // ── Runtime pools ──

  async fetchRuntimePools(): Promise<RuntimePool[]> {
    const url = `${this.getBaseUrl()}/api/runtime-pools`;
    const res = await fetch(url, { headers: this.getHeaders() });
    const data = await runtimePoolResponse<{ pools: RuntimePool[] }>(
      res,
      "Failed to fetch runtime pools",
    );
    return data.pools;
  }

  async fetchRuntimePool(id: string): Promise<RuntimePool> {
    const url = `${this.getBaseUrl()}/api/runtime-pools/${encodeURIComponent(id)}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    const data = await runtimePoolResponse<{ pool: RuntimePool }>(
      res,
      "Failed to fetch runtime pool",
    );
    return data.pool;
  }

  async createRuntimePool(input: RuntimePoolInput): Promise<RuntimePool> {
    const url = `${this.getBaseUrl()}/api/runtime-pools`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(input),
    });
    const data = await runtimePoolResponse<{ pool: RuntimePool }>(
      res,
      "Failed to create runtime pool",
    );
    return data.pool;
  }

  async updateRuntimePool(id: string, input: Partial<RuntimePoolInput>): Promise<RuntimePool> {
    const url = `${this.getBaseUrl()}/api/runtime-pools/${encodeURIComponent(id)}`;
    const res = await fetch(url, {
      method: "PATCH",
      headers: this.getHeaders(),
      body: JSON.stringify(input),
    });
    const data = await runtimePoolResponse<{ pool: RuntimePool }>(
      res,
      "Failed to update runtime pool",
    );
    return data.pool;
  }

  /** `force` unbinds the pool's agents first; without it a bound pool answers 409. */
  async deleteRuntimePool(id: string, force = false): Promise<void> {
    const suffix = force ? "?force=true" : "";
    const url = `${this.getBaseUrl()}/api/runtime-pools/${encodeURIComponent(id)}${suffix}`;
    const res = await fetch(url, { method: "DELETE", headers: this.getHeaders() });
    await runtimePoolResponse<{ deleted: true }>(res, "Failed to delete runtime pool");
  }

  async fetchRuntimePoolRuntimes(id: string): Promise<RuntimePoolRuntime[]> {
    const url = `${this.getBaseUrl()}/api/runtime-pools/${encodeURIComponent(id)}/runtimes`;
    const res = await fetch(url, { headers: this.getHeaders() });
    const data = await runtimePoolResponse<{ runtimes: RuntimePoolRuntime[] }>(
      res,
      "Failed to fetch pool runtimes",
    );
    return data.runtimes;
  }

  /** Create an offline agent that is already bound to the pool. */
  async createRuntimePoolAgent(id: string, input: RuntimePoolCreateAgentInput): Promise<Agent> {
    const url = `${this.getBaseUrl()}/api/runtime-pools/${encodeURIComponent(id)}/agents`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(input),
    });
    const data = await runtimePoolResponse<{ agent: Agent }>(res, "Failed to create agent");
    return data.agent;
  }

  /** Bind an agent to a pool, or unbind it with `poolId: null`. */
  async bindAgentRuntimePool(agentId: string, poolId: string | null): Promise<Agent> {
    const url = `${this.getBaseUrl()}/api/agents/${encodeURIComponent(agentId)}/runtime-pool`;
    const res = await fetch(url, {
      method: "PUT",
      headers: this.getHeaders(),
      body: JSON.stringify({ poolId }),
    });
    const data = await runtimePoolResponse<{ agent: Agent }>(res, "Failed to bind agent");
    return data.agent;
  }

  async fetchRuntimeControllers(): Promise<RuntimeController[]> {
    const url = `${this.getBaseUrl()}/api/runtime-controllers`;
    const res = await fetch(url, { headers: this.getHeaders() });
    const data = await runtimePoolResponse<{ controllers: RuntimeController[] }>(
      res,
      "Failed to fetch runtime controllers",
    );
    return data.controllers;
  }

  async fetchRuntimeController(id: string): Promise<RuntimeController> {
    const url = `${this.getBaseUrl()}/api/runtime-controllers/${encodeURIComponent(id)}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    const data = await runtimePoolResponse<{ controller: RuntimeController }>(
      res,
      "Failed to fetch runtime controller",
    );
    return data.controller;
  }

  async createRuntimeController(input: RuntimeControllerInput): Promise<RuntimeController> {
    const url = `${this.getBaseUrl()}/api/runtime-controllers`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(input),
    });
    const data = await runtimePoolResponse<{ controller: RuntimeController }>(
      res,
      "Failed to create runtime controller",
    );
    return data.controller;
  }

  async updateRuntimeController(
    id: string,
    input: RuntimeControllerInput,
  ): Promise<RuntimeController> {
    const url = `${this.getBaseUrl()}/api/runtime-controllers/${encodeURIComponent(id)}`;
    const res = await fetch(url, {
      method: "PATCH",
      headers: this.getHeaders(),
      body: JSON.stringify(input),
    });
    const data = await runtimePoolResponse<{ controller: RuntimeController }>(
      res,
      "Failed to update runtime controller",
    );
    return data.controller;
  }

  async deleteRuntimeController(id: string): Promise<void> {
    const url = `${this.getBaseUrl()}/api/runtime-controllers/${encodeURIComponent(id)}`;
    const res = await fetch(url, { method: "DELETE", headers: this.getHeaders() });
    await runtimePoolResponse<{ deleted: true }>(res, "Failed to delete runtime controller");
  }

  /** Mint a remote controller token. Revokes the previous token. The plaintext comes back once. */
  async mintRuntimeControllerToken(id: string): Promise<RuntimeControllerToken> {
    const url = `${this.getBaseUrl()}/api/runtime-controllers/${encodeURIComponent(id)}/token`;
    const res = await fetch(url, { method: "POST", headers: this.getHeaders() });
    return await runtimePoolResponse<RuntimeControllerToken>(
      res,
      "Failed to mint controller token",
    );
  }

  // ── Script connections ──

  async fetchScriptConnections(filters?: {
    kind?: ScriptConnectionKind | "all";
    scope?: ScriptConnectionScope | "all";
    scopeId?: string;
  }): Promise<ScriptConnectionsResponse> {
    const params = new URLSearchParams();
    if (filters?.kind && filters.kind !== "all") params.set("kind", filters.kind);
    if (filters?.scope && filters.scope !== "all") params.set("scope", filters.scope);
    if (filters?.scopeId) params.set("scopeId", filters.scopeId);
    const suffix = params.toString() ? `?${params.toString()}` : "";
    const url = `${this.getBaseUrl()}/api/script-connections${suffix}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch script connections: ${res.status}`);
    return res.json();
  }

  async fetchScriptConnection(id: string): Promise<ScriptConnectionDetailResponse> {
    const url = `${this.getBaseUrl()}/api/script-connections/${encodeURIComponent(id)}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch script connection: ${res.status}`);
    return res.json();
  }

  async upsertScriptConnection(data: UpsertScriptConnectionInput) {
    const url = `${this.getBaseUrl()}/api/script-connections`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(data),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to save connection" }));
      throw new Error(error.error || `Failed to save connection: ${res.status}`);
    }
    return res.json();
  }

  async refreshScriptConnection(id: string) {
    const url = `${this.getBaseUrl()}/api/script-connections/${id}/refresh`;
    const res = await fetch(url, { method: "POST", headers: this.getHeaders() });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to refresh connection" }));
      throw new Error(error.error || `Failed to refresh connection: ${res.status}`);
    }
    return res.json();
  }

  async setScriptConnectionEnabled(id: string, enabled: boolean) {
    const url = `${this.getBaseUrl()}/api/script-connections/${id}/disable`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify({ enabled }),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to update connection" }));
      throw new Error(error.error || `Failed to update connection: ${res.status}`);
    }
    return res.json();
  }

  async deleteScriptConnection(id: string): Promise<{ deleted: true; id: string }> {
    const url = `${this.getBaseUrl()}/api/script-connections/${encodeURIComponent(id)}`;
    const res = await fetch(url, { method: "DELETE", headers: this.getHeaders() });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to delete connection" }));
      throw new Error(error.error || `Failed to delete connection: ${res.status}`);
    }
    return res.json();
  }

  async fetchCredentialBindings() {
    const url = `${this.getBaseUrl()}/api/credential-bindings`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch credential bindings: ${res.status}`);
    return res.json();
  }

  async upsertCredentialBinding(data: UpsertCredentialBindingInput) {
    const url = `${this.getBaseUrl()}/api/credential-bindings`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(data),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to save credential binding" }));
      throw new Error(error.error || `Failed to save credential binding: ${res.status}`);
    }
    return res.json();
  }

  async fetchOAuthApps() {
    const url = `${this.getBaseUrl()}/api/oauth-apps`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch OAuth apps: ${res.status}`);
    return res.json();
  }

  async fetchIntegrationsCatalog(): Promise<IntegrationsCatalogResponse> {
    const url = `${this.getBaseUrl()}/api/integrations-catalog`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) {
      const error = await res
        .json()
        .catch(() => ({ error: "Failed to fetch integrations catalog" }));
      throw new Error(error.error || `Failed to fetch integrations catalog: ${res.status}`);
    }
    return res.json();
  }

  async fetchIntegrationsSurface(domain: string): Promise<IntegrationsSurfaceResponse> {
    const url = `${this.getBaseUrl()}/api/integrations-catalog/${encodeURIComponent(domain)}/surface`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) {
      const error = await res
        .json()
        .catch(() => ({ error: "Failed to fetch integration details" }));
      throw new Error(error.error || `Failed to fetch integration details: ${res.status}`);
    }
    return res.json();
  }

  async fetchOAuthPresets(): Promise<{ presets: OAuthPreset[] }> {
    const url = `${this.getBaseUrl()}/api/oauth-presets`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch OAuth presets: ${res.status}`);
    return res.json();
  }

  /** The static OAuth callback URL to register with providers (pre-creation). */
  async fetchOAuthRedirectUri(): Promise<{ redirectUri: string }> {
    const url = `${this.getBaseUrl()}/api/oauth/redirect-uri`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch OAuth redirect URI: ${res.status}`);
    return res.json();
  }

  async upsertOAuthApp(data: UpsertOAuthAppInput): Promise<UpsertOAuthAppResult> {
    const url = `${this.getBaseUrl()}/api/oauth-apps`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(data),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to save OAuth app" }));
      throw new Error(error.error || `Failed to save OAuth app: ${res.status}`);
    }
    return res.json();
  }

  async discoverOAuthApp(url: string): Promise<OAuthAppDiscoveryResult> {
    const res = await fetch(`${this.getBaseUrl()}/api/oauth-apps/discover`, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify({ url }),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to discover OAuth app" }));
      throw new Error(error.error || `Failed to discover OAuth app: ${res.status}`);
    }
    return res.json();
  }

  async deleteOAuthApp(idOrProvider: string): Promise<{ success: boolean }> {
    // Server resolves id-first then provider; callers pass the app id so a
    // same-provider sibling is never deleted by mistake.
    const url = `${this.getBaseUrl()}/api/oauth-apps/${encodeURIComponent(idOrProvider)}`;
    const res = await fetch(url, { method: "DELETE", headers: this.getHeaders() });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to delete OAuth app" }));
      throw new Error(error.error || `Failed to delete OAuth app: ${res.status}`);
    }
    return res.json();
  }

  async refreshOAuthApp(
    provider: string,
  ): Promise<{ refreshed: boolean; tokenStatus: string; expiresAt: string | null }> {
    const url = `${this.getBaseUrl()}/api/oauth-apps/${encodeURIComponent(provider)}/refresh`;
    const res = await fetch(url, { method: "POST", headers: this.getHeaders() });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to refresh OAuth token" }));
      throw new Error(error.error || `Failed to refresh OAuth token: ${res.status}`);
    }
    return res.json();
  }

  async disconnectOAuthApp(
    provider: string,
  ): Promise<{ disconnected: boolean; revocationAttempted?: boolean; message?: string }> {
    const url = `${this.getBaseUrl()}/api/oauth-apps/${encodeURIComponent(provider)}/tokens`;
    const res = await fetch(url, { method: "DELETE", headers: this.getHeaders() });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to disconnect OAuth app" }));
      throw new Error(error.error || `Failed to disconnect OAuth app: ${res.status}`);
    }
    return res.json();
  }

  /** List the labeled authorizations for an OAuth app (never token material). */
  async fetchOAuthAppAuthorizations(
    appId: string,
  ): Promise<{ authorizations: OAuthAuthorization[] }> {
    const url = `${this.getBaseUrl()}/api/oauth-apps/${encodeURIComponent(appId)}/authorizations`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch authorizations: ${res.status}`);
    return res.json();
  }

  /**
   * Build an authorization URL for a labeled authorization (id-keyed). The
   * caller navigates the browser to `authorizeUrl` to run the OAuth dance.
   */
  async fetchOAuthAuthorizeUrl(appId: string, label?: string): Promise<OAuthAuthorizeUrlResult> {
    const url = `${this.getBaseUrl()}/api/oauth-apps/${encodeURIComponent(appId)}/authorize-url`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(label ? { label } : {}),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to build authorize URL" }));
      throw new Error(error.error || `Failed to build authorize URL: ${res.status}`);
    }
    return res.json();
  }

  /** Force-refresh a single labeled authorization (never returns token values). */
  async refreshOAuthAuthorization(
    authorizationId: string,
  ): Promise<{ ok: boolean; status: string; expiresAt: string | null }> {
    const url = `${this.getBaseUrl()}/api/oauth-authorizations/${encodeURIComponent(authorizationId)}/refresh`;
    const res = await fetch(url, { method: "POST", headers: this.getHeaders() });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to refresh authorization" }));
      throw new Error(error.error || `Failed to refresh authorization: ${res.status}`);
    }
    return res.json();
  }

  /** Revoke (best-effort) and delete a single labeled authorization. */
  async deleteOAuthAuthorization(
    authorizationId: string,
  ): Promise<{ deleted: boolean; revocationAttempted: boolean }> {
    const url = `${this.getBaseUrl()}/api/oauth-authorizations/${encodeURIComponent(authorizationId)}`;
    const res = await fetch(url, { method: "DELETE", headers: this.getHeaders() });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to revoke authorization" }));
      throw new Error(error.error || `Failed to revoke authorization: ${res.status}`);
    }
    return res.json();
  }

  // ── External script API endpoints (script_apis) ──

  async fetchScriptApis(scriptId: string): Promise<ScriptApiRecord[]> {
    const url = `${this.getBaseUrl()}/api/scripts/${scriptId}/apis`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch script APIs: ${res.status}`);
    const data = (await res.json()) as { apis: ScriptApiRecord[] };
    return data.apis;
  }

  async createScriptApi(
    scriptId: string,
    data: { authMode: ScriptApiAuthMode; label?: string; agentId?: string },
  ): Promise<ScriptApiWithSecret> {
    const url = `${this.getBaseUrl()}/api/scripts/${scriptId}/apis`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(data),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to create endpoint" }));
      throw new Error(error.error || `Failed to create endpoint: ${res.status}`);
    }
    return res.json();
  }

  async revealScriptApiSecret(scriptId: string, endpointId: string): Promise<string | null> {
    const url = `${this.getBaseUrl()}/api/scripts/${scriptId}/apis/${endpointId}/secret`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to reveal token: ${res.status}`);
    const data = (await res.json()) as { token: string | null };
    return data.token;
  }

  async updateScriptApi(
    scriptId: string,
    endpointId: string,
    data: { enabled?: boolean; label?: string | null },
  ): Promise<ScriptApiRecord> {
    const url = `${this.getBaseUrl()}/api/scripts/${scriptId}/apis/${endpointId}`;
    const res = await fetch(url, {
      method: "PATCH",
      headers: this.getHeaders(),
      body: JSON.stringify(data),
    });
    if (!res.ok) throw new Error(`Failed to update endpoint: ${res.status}`);
    return res.json();
  }

  async rotateScriptApiSecret(scriptId: string, endpointId: string): Promise<ScriptApiWithSecret> {
    const url = `${this.getBaseUrl()}/api/scripts/${scriptId}/apis/${endpointId}/rotate`;
    const res = await fetch(url, { method: "POST", headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to rotate token: ${res.status}`);
    return res.json();
  }

  async deleteScriptApi(scriptId: string, endpointId: string): Promise<void> {
    const url = `${this.getBaseUrl()}/api/scripts/${scriptId}/apis/${endpointId}`;
    const res = await fetch(url, { method: "DELETE", headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to delete endpoint: ${res.status}`);
  }

  async fetchExecutorTypes(): Promise<ExecutorTypeInfo[]> {
    const url = `${this.getBaseUrl()}/api/executor-types`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) return [];
    const data = await res.json();
    return data.executorTypes ?? [];
  }

  async fetchExecutorType(type: string): Promise<ExecutorTypeInfo | null> {
    const url = `${this.getBaseUrl()}/api/executor-types/${encodeURIComponent(type)}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) return null;
    return res.json();
  }

  async dbQuery(sql: string, params?: unknown[]): Promise<import("./types").DbQueryResponse> {
    const url = `${this.getBaseUrl()}/api/db-query`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify({ sql, params }),
    });
    if (!res.ok) {
      // 400 answers { error: <text> }; 408 and 429 answer { error: <code>, message: <text> }.
      const body = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
      const detail = body.message || body.error;
      throw new Error(
        detail
          ? `Query failed (${res.status}): ${detail}`
          : `Failed to execute query: ${res.status}`,
      );
    }
    return res.json();
  }

  // Prompt Templates

  async fetchPromptTemplates(filters?: {
    eventType?: string;
    scope?: string;
    isDefault?: boolean;
  }): Promise<{ templates: PromptTemplate[] }> {
    const params = new URLSearchParams();
    if (filters?.eventType) params.set("eventType", filters.eventType);
    if (filters?.scope) params.set("scope", filters.scope);
    if (filters?.isDefault !== undefined) params.set("isDefault", String(filters.isDefault));
    const queryString = params.toString();
    const url = `${this.getBaseUrl()}/api/prompt-templates${queryString ? `?${queryString}` : ""}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch prompt templates: ${res.status}`);
    return res.json();
  }

  async fetchPromptTemplate(
    id: string,
  ): Promise<{ template: PromptTemplate; history: PromptTemplateHistory[] }> {
    const url = `${this.getBaseUrl()}/api/prompt-templates/${id}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch prompt template: ${res.status}`);
    return res.json();
  }

  async fetchPromptTemplateEvents(): Promise<{ events: EventDefinition[] }> {
    const url = `${this.getBaseUrl()}/api/prompt-templates/events`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch prompt template events: ${res.status}`);
    return res.json();
  }

  async previewPromptTemplate(data: {
    eventType: string;
    body?: string;
    variables?: Record<string, unknown>;
  }): Promise<PreviewResponse> {
    const url = `${this.getBaseUrl()}/api/prompt-templates/preview`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(data),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to preview template" }));
      throw new Error(error.error || `Failed to preview template: ${res.status}`);
    }
    return res.json();
  }

  async renderPromptTemplate(data: {
    eventType: string;
    variables?: Record<string, unknown>;
    agentId?: string;
    repoId?: string;
  }): Promise<import("./types").RenderResponse> {
    const url = `${this.getBaseUrl()}/api/prompt-templates/render`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(data),
    });
    if (!res.ok) {
      throw new Error(`Failed to render prompt template: ${res.status}`);
    }
    return res.json();
  }

  async upsertPromptTemplate(data: UpsertPromptTemplateInput): Promise<PromptTemplate> {
    const url = `${this.getBaseUrl()}/api/prompt-templates`;
    const res = await fetch(url, {
      method: "PUT",
      headers: this.getHeaders(),
      body: JSON.stringify(data),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to upsert prompt template" }));
      throw new Error(error.error || `Failed to upsert prompt template: ${res.status}`);
    }
    return res.json();
  }

  async checkoutPromptTemplate(id: string, version: number): Promise<PromptTemplate> {
    const url = `${this.getBaseUrl()}/api/prompt-templates/${id}/checkout`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify({ version }),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to checkout prompt template" }));
      throw new Error(error.error || `Failed to checkout prompt template: ${res.status}`);
    }
    return res.json();
  }

  async resetPromptTemplate(id: string): Promise<{ success: boolean }> {
    const url = `${this.getBaseUrl()}/api/prompt-templates/${id}/reset`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to reset prompt template" }));
      throw new Error(error.error || `Failed to reset prompt template: ${res.status}`);
    }
    return res.json();
  }

  async deletePromptTemplate(id: string): Promise<{ success: boolean }> {
    const url = `${this.getBaseUrl()}/api/prompt-templates/${id}`;
    const res = await fetch(url, { method: "DELETE", headers: this.getHeaders() });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to delete prompt template" }));
      throw new Error(error.error || `Failed to delete prompt template: ${res.status}`);
    }
    return res.json();
  }

  // Approval Requests

  async fetchApprovalRequests(filters?: {
    status?: string;
    workflowRunId?: string;
    limit?: number;
  }): Promise<ApprovalRequestsResponse> {
    const params = new URLSearchParams();
    if (filters?.status) params.set("status", filters.status);
    if (filters?.workflowRunId) params.set("workflowRunId", filters.workflowRunId);
    if (filters?.limit != null) params.set("limit", String(filters.limit));
    const qs = params.toString();
    const url = `${this.getBaseUrl()}/api/approval-requests${qs ? `?${qs}` : ""}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch approval requests: ${res.status}`);
    return res.json();
  }

  /** List-view rows (`fields=slim`): no question bodies or answers, plus `questionCount`. */
  async fetchApprovalRequestSummaries(filters?: {
    status?: string;
    limit?: number;
  }): Promise<ApprovalRequestSummariesResponse> {
    const params = new URLSearchParams({ fields: "slim" });
    if (filters?.status) params.set("status", filters.status);
    if (filters?.limit != null) params.set("limit", String(filters.limit));
    const url = `${this.getBaseUrl()}/api/approval-requests?${params.toString()}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch approval requests: ${res.status}`);
    return res.json();
  }

  /** The error carries the HTTP `status` (403: the caller may not see this request). */
  async fetchApprovalRequest(id: string): Promise<{ approvalRequest: ApprovalRequest }> {
    const url = `${this.getBaseUrl()}/api/approval-requests/${id}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) {
      throw Object.assign(new Error(`Failed to fetch approval request: ${res.status}`), {
        status: res.status,
      });
    }
    return res.json();
  }

  /**
   * The server records the responder from the credential (a user token's user,
   * or `operator` for the shared key). `claimedRespondedBy` travels as the
   * body's `respondedBy` and is stored only as an unverified display name.
   * A 200 can leave the request `pending` while its policy needs more approvals.
   */
  async respondToApprovalRequest(
    id: string,
    responses: Record<string, unknown>,
    claimedRespondedBy?: string,
  ): Promise<{ approvalRequest: ApprovalRequest }> {
    const url = `${this.getBaseUrl()}/api/approval-requests/${id}/respond`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      ...lasting({ responses, respondedBy: claimedRespondedBy }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      const message =
        body !== null &&
        typeof body === "object" &&
        typeof (body as { error?: unknown }).error === "string"
          ? (body as { error: string }).error
          : `Failed to respond to approval request: ${res.status}`;
      throw new ApprovalRespondError(message, res.status);
    }
    return res.json();
  }

  async cancelApprovalRequest(
    id: string,
    reason?: string,
  ): Promise<{
    approvalRequest: ApprovalRequest;
    alreadyCancelled: boolean;
    runCancelled: boolean;
  }> {
    const url = `${this.getBaseUrl()}/api/approval-requests/${id}/cancel`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      ...lasting({ reason }),
    });
    if (!res.ok) throw new Error(`Failed to cancel approval request: ${res.status}`);
    return res.json();
  }

  // Skills
  async fetchSkills(filters?: {
    type?: string;
    scope?: string;
    agentId?: string;
    enabled?: string;
    search?: string;
  }): Promise<SkillsResponse> {
    const params = new URLSearchParams();
    if (filters?.type) params.set("type", filters.type);
    if (filters?.scope) params.set("scope", filters.scope);
    if (filters?.agentId) params.set("agentId", filters.agentId);
    if (filters?.enabled) params.set("enabled", filters.enabled);
    if (filters?.search) params.set("search", filters.search);
    const qs = params.toString();
    const url = `${this.getBaseUrl()}/api/skills${qs ? `?${qs}` : ""}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch skills: ${res.status}`);
    return res.json();
  }

  async fetchSkill(id: string): Promise<Skill> {
    const url = `${this.getBaseUrl()}/api/skills/${id}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch skill: ${res.status}`);
    return res.json();
  }

  async fetchSkillUsage(window: SkillUsageWindow, tzOffset: number): Promise<SkillUsageSummary> {
    const params = new URLSearchParams({ window, tzOffset: String(tzOffset) });
    const url = `${this.getBaseUrl()}/api/skills/usage?${params}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch skill usage: ${res.status}`);
    return res.json();
  }

  async fetchSkillUsageDetail(
    id: string,
    window: SkillUsageWindow,
    tzOffset: number,
  ): Promise<SkillUsageDetail> {
    const params = new URLSearchParams({ window, tzOffset: String(tzOffset) });
    const url = `${this.getBaseUrl()}/api/skills/${id}/usage?${params}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch skill usage: ${res.status}`);
    return res.json();
  }

  async fetchSkillFiles(id: string): Promise<SkillFilesResponse> {
    const url = `${this.getBaseUrl()}/api/skills/${id}/files`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch skill files: ${res.status}`);
    return res.json();
  }

  async fetchSkillFile(id: string, path: string): Promise<{ file: SkillFile }> {
    // The route matches segments after /files/, so encode each segment
    // individually and keep the slashes literal.
    const encodedPath = path.split("/").map(encodeURIComponent).join("/");
    const url = `${this.getBaseUrl()}/api/skills/${id}/files/${encodedPath}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch skill file: ${res.status}`);
    return res.json();
  }

  async createSkill(data: {
    content: string;
    type?: string;
    scope?: string;
    ownerAgentId?: string;
    systemDefault?: boolean;
  }): Promise<{ skill: Skill }> {
    const url = `${this.getBaseUrl()}/api/skills`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(data),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to create skill" }));
      throw new Error(error.error || `Failed to create skill: ${res.status}`);
    }
    return res.json();
  }

  async updateSkill(id: string, data: Record<string, unknown>): Promise<{ skill: Skill }> {
    const url = `${this.getBaseUrl()}/api/skills/${id}`;
    const res = await fetch(url, {
      method: "PUT",
      headers: this.getHeaders(),
      body: JSON.stringify(data),
    });
    if (!res.ok) throw await assetWriteError(res, "Failed to update skill");
    return res.json();
  }

  async deleteSkill(id: string): Promise<{ success: boolean }> {
    const url = `${this.getBaseUrl()}/api/skills/${id}`;
    const res = await fetch(url, { method: "DELETE", headers: this.getHeaders() });
    if (!res.ok) throw await assetWriteError(res, "Failed to delete skill");
    return res.json();
  }

  async installSkill(skillId: string, agentId: string): Promise<unknown> {
    const url = `${this.getBaseUrl()}/api/skills/${skillId}/install`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify({ agentId }),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to install skill" }));
      throw new Error(error.error || `Failed to install skill: ${res.status}`);
    }
    return res.json();
  }

  async uninstallSkill(skillId: string, agentId: string): Promise<{ success: boolean }> {
    const url = `${this.getBaseUrl()}/api/skills/${skillId}/install/${agentId}`;
    const res = await fetch(url, { method: "DELETE", headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to uninstall skill: ${res.status}`);
    return res.json();
  }

  async fetchAgentSkills(agentId: string): Promise<AgentSkillsResponse> {
    const url = `${this.getBaseUrl()}/api/agents/${agentId}/skills`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch agent skills: ${res.status}`);
    return res.json();
  }

  async installRemoteSkill(data: {
    sourceRepo: string;
    sourcePath?: string;
    scope?: string;
    isComplex?: boolean;
  }): Promise<{ skill: Skill }> {
    const url = `${this.getBaseUrl()}/api/skills/install-remote`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(data),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to install remote skill" }));
      throw new Error(error.error || `Failed to install remote skill: ${res.status}`);
    }
    return res.json();
  }

  async syncRemoteSkills(options?: {
    skillId?: string;
    force?: boolean;
  }): Promise<{ updated: number; checked: number; errors: string[] }> {
    const url = `${this.getBaseUrl()}/api/skills/sync-remote`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(options || {}),
    });
    if (!res.ok) throw new Error(`Failed to sync remote skills: ${res.status}`);
    return res.json();
  }

  // ─── MCP Servers ──────────────────────────────────────────────────────────

  async fetchMcpServers(filters?: {
    scope?: string;
    transport?: string;
    ownerAgentId?: string;
    enabled?: string;
    search?: string;
  }): Promise<McpServersResponse> {
    const params = new URLSearchParams();
    if (filters?.scope) params.set("scope", filters.scope);
    if (filters?.transport) params.set("transport", filters.transport);
    if (filters?.ownerAgentId) params.set("ownerAgentId", filters.ownerAgentId);
    if (filters?.enabled) params.set("enabled", filters.enabled);
    if (filters?.search) params.set("search", filters.search);
    const qs = params.toString();
    const url = `${this.getBaseUrl()}/api/mcp-servers${qs ? `?${qs}` : ""}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch MCP servers: ${res.status}`);
    return res.json();
  }

  async fetchMcpServer(id: string): Promise<McpServer> {
    const url = `${this.getBaseUrl()}/api/mcp-servers/${id}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch MCP server: ${res.status}`);
    return res.json();
  }

  async createMcpServer(data: {
    name: string;
    transport: string;
    description?: string;
    scope?: string;
    ownerAgentId?: string;
    command?: string;
    args?: string;
    url?: string;
    headers?: string;
    envConfigKeys?: string;
    headerConfigKeys?: string;
  }): Promise<{ server: McpServer }> {
    const url = `${this.getBaseUrl()}/api/mcp-servers`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(data),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to create MCP server" }));
      throw new Error(error.error || `Failed to create MCP server: ${res.status}`);
    }
    return res.json();
  }

  async updateMcpServer(id: string, data: Record<string, unknown>): Promise<{ server: McpServer }> {
    const url = `${this.getBaseUrl()}/api/mcp-servers/${id}`;
    const res = await fetch(url, {
      method: "PUT",
      headers: this.getHeaders(),
      body: JSON.stringify(data),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to update MCP server" }));
      throw new Error(error.error || `Failed to update MCP server: ${res.status}`);
    }
    return res.json();
  }

  async deleteMcpServer(id: string): Promise<{ success: boolean }> {
    const url = `${this.getBaseUrl()}/api/mcp-servers/${id}`;
    const res = await fetch(url, { method: "DELETE", headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to delete MCP server: ${res.status}`);
    return res.json();
  }

  async installMcpServer(serverId: string, agentId: string): Promise<unknown> {
    const url = `${this.getBaseUrl()}/api/mcp-servers/${serverId}/install`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify({ agentId }),
    });
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: "Failed to install MCP server" }));
      throw new Error(error.error || `Failed to install MCP server: ${res.status}`);
    }
    return res.json();
  }

  async uninstallMcpServer(serverId: string, agentId: string): Promise<{ success: boolean }> {
    const url = `${this.getBaseUrl()}/api/mcp-servers/${serverId}/install/${agentId}`;
    const res = await fetch(url, { method: "DELETE", headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to uninstall MCP server: ${res.status}`);
    return res.json();
  }

  async fetchApiKeyStatuses(keyType?: string): Promise<ApiKeyStatusResponse> {
    const params = new URLSearchParams();
    if (keyType) params.set("keyType", keyType);
    const qs = params.toString();
    const url = `${this.getBaseUrl()}/api/keys/status${qs ? `?${qs}` : ""}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch API key statuses: ${res.status}`);
    return res.json();
  }

  async fetchKeyWindowUsage(filter: {
    keyType: string;
    keySuffix: string;
  }): Promise<import("./types").KeyWindowUsageResponse> {
    const params = new URLSearchParams(filter);
    const url = `${this.getBaseUrl()}/api/keys/window-usage?${params.toString()}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch window usage: ${res.status}`);
    return res.json();
  }

  async fetchApiKeyCosts(keyType?: string): Promise<import("./types").KeyCostResponse> {
    const params = new URLSearchParams();
    if (keyType) params.set("keyType", keyType);
    const qs = params.toString();
    const url = `${this.getBaseUrl()}/api/keys/costs${qs ? `?${qs}` : ""}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch API key costs: ${res.status}`);
    return res.json();
  }

  async setApiKeyName(args: {
    keyType: string;
    keySuffix: string;
    name: string | null;
    scope?: string;
    scopeId?: string;
  }): Promise<{ success: boolean; keyType: string; keySuffix: string; name: string | null }> {
    const url = `${this.getBaseUrl()}/api/keys/name`;
    const res = await fetch(url, {
      method: "PATCH",
      headers: this.getHeaders(),
      body: JSON.stringify(args),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "Failed to set key name" }));
      throw new Error(err.error || `Failed to set key name: ${res.status}`);
    }
    return res.json();
  }

  async fetchSubscriptionPlans(): Promise<SubscriptionPlansResponse> {
    const url = `${this.getBaseUrl()}/api/keys/plans`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch subscription plans: ${res.status}`);
    return res.json();
  }

  /** Set a credential's subscription plan. `plan: null` goes back to the detected plan. */
  async setApiKeyPlan(args: {
    keyType: string;
    keySuffix: string;
    plan: string | null;
  }): Promise<{ success: boolean; keyType: string; keySuffix: string; plan: string | null }> {
    const url = `${this.getBaseUrl()}/api/keys/plan`;
    const res = await fetch(url, {
      method: "PATCH",
      headers: this.getHeaders(),
      body: JSON.stringify(args),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "Failed to set key plan" }));
      throw new Error(err.error || `Failed to set key plan: ${res.status}`);
    }
    return res.json();
  }

  async clearApiKeyRateLimit(args: {
    keyType: string;
    keySuffix: string;
    scope?: string;
    scopeId?: string;
  }): Promise<{ success: boolean; cleared: boolean; message: string }> {
    const url = `${this.getBaseUrl()}/api/keys/clear-rate-limit`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(args),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "Failed to clear rate limit" }));
      throw new Error(err.error || `Failed to clear rate limit: ${res.status}`);
    }
    return res.json();
  }

  async fetchAgentMcpServers(agentId: string): Promise<AgentMcpServersResponse> {
    const url = `${this.getBaseUrl()}/api/agents/${agentId}/mcp-servers`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch agent MCP servers: ${res.status}`);
    return res.json();
  }

  // ─── MCP OAuth ────────────────────────────────────────────────────────────

  async fetchMcpOAuthStatus(mcpServerId: string): Promise<McpOAuthStatusResponse> {
    const url = `${this.getBaseUrl()}/api/mcp-oauth/${mcpServerId}/status`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch OAuth status: ${res.status}`);
    return res.json();
  }

  async fetchMcpOAuthMetadata(mcpServerId: string): Promise<McpOAuthMetadataResponse> {
    const url = `${this.getBaseUrl()}/api/mcp-oauth/${mcpServerId}/metadata`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "Failed to fetch OAuth metadata" }));
      throw new Error(err.error || `Failed to fetch OAuth metadata: ${res.status}`);
    }
    return res.json();
  }

  /**
   * Fetch the OAuth provider URL for an MCP server. The caller then navigates
   * the browser to `providerUrl`.
   *
   * Using a separate authed endpoint (instead of navigating straight to
   * `/api/mcp-oauth/:id/authorize`) keeps the Bearer auth header on the API
   * call and lets the browser redirect freely to the external OAuth provider.
   */
  async fetchMcpOAuthAuthorizeUrl(
    mcpServerId: string,
    options?: { redirect?: string; scopes?: string },
  ): Promise<{ providerUrl: string }> {
    const params = new URLSearchParams();
    if (options?.redirect) params.set("redirect", options.redirect);
    if (options?.scopes) params.set("scopes", options.scopes);
    const qs = params.toString();
    const url = `${this.getBaseUrl()}/api/mcp-oauth/${mcpServerId}/authorize-url${qs ? `?${qs}` : ""}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "Failed to start OAuth flow" }));
      throw new Error(err.error || `Failed to start OAuth flow: ${res.status}`);
    }
    return res.json();
  }

  async refreshMcpOAuthToken(
    mcpServerId: string,
  ): Promise<{ ok: boolean; expiresAt: string | null; scope: string | null }> {
    const url = `${this.getBaseUrl()}/api/mcp-oauth/${mcpServerId}/refresh`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify({}),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "Failed to refresh OAuth token" }));
      throw new Error(err.error || `Failed to refresh OAuth token: ${res.status}`);
    }
    return res.json();
  }

  async disconnectMcpOAuth(mcpServerId: string): Promise<{ ok: boolean }> {
    const url = `${this.getBaseUrl()}/api/mcp-oauth/${mcpServerId}`;
    const res = await fetch(url, { method: "DELETE", headers: this.getHeaders() });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "Failed to disconnect OAuth" }));
      throw new Error(err.error || `Failed to disconnect OAuth: ${res.status}`);
    }
    return res.json();
  }

  async registerMcpOAuthManualClient(
    mcpServerId: string,
    data: {
      clientId: string;
      clientSecret?: string;
      authorizationServerIssuer?: string;
      authorizeUrl?: string;
      tokenUrl?: string;
      revocationUrl?: string;
      scopes?: string[];
    },
  ): Promise<{ ok: boolean }> {
    const url = `${this.getBaseUrl()}/api/mcp-oauth/${mcpServerId}/manual-client`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(data),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "Failed to register manual client" }));
      throw new Error(err.error || `Failed to register manual client: ${res.status}`);
    }
    return res.json();
  }

  // ─── Budgets ───────────────────────────────────────────────────────────────

  async fetchBudgets(): Promise<BudgetsResponse> {
    const url = `${this.getBaseUrl()}/api/budgets`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch budgets: ${res.status}`);
    return res.json();
  }

  async fetchBudgetRefusals(limit?: number): Promise<BudgetRefusalsResponse> {
    const params = limit ? `?limit=${limit}` : "";
    const url = `${this.getBaseUrl()}/api/budgets/refusals${params}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch budget refusals: ${res.status}`);
    return res.json();
  }

  /** Pass scopeId="" for global; the wire format substitutes "_global". */
  async upsertBudget(scope: BudgetScope, scopeId: string, dailyBudgetUsd: number): Promise<Budget> {
    const wireScopeId = scope === "global" ? "_global" : scopeId;
    const url = `${this.getBaseUrl()}/api/budgets/${scope}/${encodeURIComponent(wireScopeId)}`;
    const res = await fetch(url, {
      method: "PUT",
      headers: this.getHeaders(),
      body: JSON.stringify({ dailyBudgetUsd }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "Failed to upsert budget" }));
      throw new Error(err.error || `Failed to upsert budget: ${res.status}`);
    }
    return res.json();
  }

  async deleteBudget(scope: BudgetScope, scopeId: string): Promise<void> {
    const wireScopeId = scope === "global" ? "_global" : scopeId;
    const url = `${this.getBaseUrl()}/api/budgets/${scope}/${encodeURIComponent(wireScopeId)}`;
    const res = await fetch(url, { method: "DELETE", headers: this.getHeaders() });
    if (!res.ok && res.status !== 404) {
      const err = await res.json().catch(() => ({ error: "Failed to delete budget" }));
      throw new Error(err.error || `Failed to delete budget: ${res.status}`);
    }
  }

  // ─── Pricing ───────────────────────────────────────────────────────────────

  async fetchPricing(): Promise<PricingResponse> {
    const url = `${this.getBaseUrl()}/api/pricing`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch pricing: ${res.status}`);
    return res.json();
  }

  async insertPricingRow(input: {
    provider: PricingProvider;
    model: string;
    tokenClass: PricingTokenClass;
    pricePerMillionUsd: number;
    effectiveFrom?: number;
  }): Promise<PricingRow> {
    const url = `${this.getBaseUrl()}/api/pricing/${input.provider}/${encodeURIComponent(input.model)}/${input.tokenClass}`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify({
        pricePerMillionUsd: input.pricePerMillionUsd,
        effectiveFrom: input.effectiveFrom,
      }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "Failed to insert pricing row" }));
      throw new Error(err.error || `Failed to insert pricing row: ${res.status}`);
    }
    return res.json();
  }

  async deletePricingRow(
    provider: PricingProvider,
    model: string,
    tokenClass: PricingTokenClass,
    effectiveFrom: number,
  ): Promise<void> {
    const url = `${this.getBaseUrl()}/api/pricing/${provider}/${encodeURIComponent(model)}/${tokenClass}/${effectiveFrom}`;
    const res = await fetch(url, { method: "DELETE", headers: this.getHeaders() });
    if (!res.ok && res.status !== 404) {
      const err = await res.json().catch(() => ({ error: "Failed to delete pricing row" }));
      throw new Error(err.error || `Failed to delete pricing row: ${res.status}`);
    }
  }

  async listMemory(
    input: import("./types").MemoryListRequest,
  ): Promise<import("./types").MemoryListResponse> {
    const url = `${this.getBaseUrl()}/api/memory/list`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(input),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "Failed to list memory" }));
      throw new Error(err.error || `Failed to list memory: ${res.status}`);
    }
    return res.json();
  }

  async listMemoryKeys(prefix: string): Promise<import("./types").MemoryKeysResponse> {
    const url = `${this.getBaseUrl()}/api/memory/keys?prefix=${encodeURIComponent(prefix)}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "Failed to list memory keys" }));
      throw new Error(err.error || `Failed to list memory keys: ${res.status}`);
    }
    return res.json();
  }

  async getMemoryChunks(memoryId: string): Promise<import("./types").MemoryChunksResponse> {
    const url = `${this.getBaseUrl()}/api/memory/chunks?memoryId=${encodeURIComponent(memoryId)}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "Failed to load memory" }));
      throw new Error(err.error || `Failed to load memory: ${res.status}`);
    }
    return res.json();
  }

  async deleteMemory(id: string): Promise<{ deleted: boolean }> {
    const url = `${this.getBaseUrl()}/api/memory/${id}`;
    const res = await fetch(url, { method: "DELETE", headers: this.getHeaders() });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "Failed to delete memory" }));
      throw new Error(err.error || `Failed to delete memory: ${res.status}`);
    }
    return res.json();
  }

  async fetchMemoryUsefulness(days = 30): Promise<import("./types").MemoryUsefulnessStats | null> {
    const url = `${this.getBaseUrl()}/api/memory/usefulness?days=${days}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    // Older API servers predate `/api/memory/usefulness`. Return null on any
    // non-2xx so the /memory page hides the Usefulness panel instead of
    // surfacing an error.
    if (!res.ok) return null;
    return res.json();
  }

  // ─── Users (Phase 2 ≥1.76.0; Phase 064 step-8 ≥1.80.0) ──────────────────

  /**
   * Resolve the principal behind the configured bearer (DES-771). `null`
   * strictly means "older server — the route doesn't exist" (404). Every
   * other failure (network, 5xx, 401 on a revoked token) throws so
   * react-query retries and refetches on focus/reconnect instead of the
   * caller mistaking a transient blip for an unsupported server.
   */
  /**
   * `connection` pins the request to the connection its query key names, so
   * an answer is never cached under another connection's key. Default: the
   * active connection.
   */
  async whoami(connection: Config = getConfig()): Promise<WhoamiResponse | null> {
    const res = await fetchAs(connection, `${this.getBaseUrl(connection)}/api/whoami`, {
      headers: this.getHeaders(connection),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Failed to resolve whoami: ${res.status}`);
    return (await res.json()) as WhoamiResponse;
  }

  /**
   * Does the API still accept `connection`'s key? `rejected` only on a 401.
   * Any other answer is `accepted`: the server checks the key before it
   * routes, so an older API without `/api/whoami` answers 404. Throws on a
   * network failure. It bypasses this file's `fetch`, so the check never
   * reports itself as a rejection.
   */
  async checkAccess(connection: AccessConnection): Promise<"accepted" | "rejected"> {
    const base =
      import.meta.env.DEV && connection.apiUrl === "http://localhost:3013" ? "" : connection.apiUrl;
    const url = `${base.replace(/\/+$/, "")}/api/whoami`;
    const res = await globalThis.fetch(
      url,
      withAddressSpace(url, { headers: { Authorization: `Bearer ${connection.apiKey}` } }),
    );
    return res.status === 401 ? "rejected" : "accepted";
  }

  /**
   * A one-shot ticket for the realtime socket (a browser WebSocket cannot send
   * `Authorization`). Single use, 60 s. The error carries the HTTP `status`.
   */
  async fetchRealtimeTicket(): Promise<string> {
    const res = await fetch(`${this.getBaseUrl()}/api/realtime/ticket`, {
      method: "POST",
      headers: this.getHeaders(),
    });
    if (!res.ok) {
      throw Object.assign(new Error(`Failed to get a realtime ticket: ${res.status}`), {
        status: res.status,
      });
    }
    return ((await res.json()) as { ticket: string }).ticket;
  }

  /** The realtime socket URL for a ticket. The dev proxy forwards `/api` upgrades. */
  realtimeSocketUrl(ticket: string): string {
    const url = new URL(`${this.getBaseUrl() || window.location.origin}/api/realtime`);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("ticket", ticket);
    return url.toString();
  }

  async listUsers(opts?: { recentEvents?: number }): Promise<User[]> {
    const qs = new URLSearchParams();
    if (opts?.recentEvents !== undefined) qs.set("recentEvents", String(opts.recentEvents));
    const q = qs.toString();
    const url = `${this.getBaseUrl()}/api/users${q ? `?${q}` : ""}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to list users: ${res.status}`);
    const data = (await res.json()) as UsersResponse;
    return data.users;
  }

  async getUser(id: string, opts?: { recentEvents?: number }): Promise<User> {
    const qs = new URLSearchParams();
    if (opts?.recentEvents !== undefined) qs.set("recentEvents", String(opts.recentEvents));
    const q = qs.toString();
    const url = `${this.getBaseUrl()}/api/users/${encodeURIComponent(id)}${q ? `?${q}` : ""}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch user: ${res.status}`);
    const body = (await res.json()) as UserResponse;
    return body.user;
  }

  async createUser(data: CreateUserInput): Promise<User> {
    const url = `${this.getBaseUrl()}/api/users`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(data),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "Failed to create user" }));
      throw new Error(err.error || `Failed to create user: ${res.status}`);
    }
    const body = (await res.json()) as UserResponse;
    return body.user;
  }

  async updateUser(id: string, data: UpdateUserInput): Promise<User> {
    const url = `${this.getBaseUrl()}/api/users/${encodeURIComponent(id)}`;
    const res = await fetch(url, {
      method: "PATCH",
      headers: this.getHeaders(),
      body: JSON.stringify(data),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "Failed to update user" }));
      throw new Error(err.error || `Failed to update user: ${res.status}`);
    }
    const body = (await res.json()) as UserResponse;
    return body.user;
  }

  async mintUserToken(id: string, label?: string | null): Promise<MintTokenResponse> {
    const url = `${this.getBaseUrl()}/api/users/${encodeURIComponent(id)}/mcp-tokens`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify({ label: label ?? null }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "Failed to mint token" }));
      throw new Error(err.error || `Failed to mint token: ${res.status}`);
    }
    return (await res.json()) as MintTokenResponse;
  }

  /** Invite a teammate. The response's `inviteUrl` carries a one-time code: never log it. */
  async createInvite(data: CreateInviteInput): Promise<CreateInviteResponse> {
    const url = `${this.getBaseUrl()}/api/invites`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(data),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
      const code = typeof body?.error === "string" ? body.error : null;
      throw new InviteApiError(code ?? `Failed to create invite: ${res.status}`, res.status, code);
    }
    return (await res.json()) as CreateInviteResponse;
  }

  async fetchRbacRoles(): Promise<RbacRolesResponse> {
    return this.rbacRequest("GET", "/api/rbac/roles", "Failed to fetch roles");
  }

  async createRbacRole(input: RbacRoleCreateInput): Promise<RbacRole> {
    return this.rbacRequest("POST", "/api/rbac/roles", "Failed to create role", input);
  }

  async updateRbacRole(id: string, input: RbacRoleInput): Promise<RbacRole> {
    const path = `/api/rbac/roles/${encodeURIComponent(id)}`;
    return this.rbacRequest("PATCH", path, "Failed to save role", input);
  }

  async deleteRbacRole(id: string): Promise<void> {
    const path = `/api/rbac/roles/${encodeURIComponent(id)}`;
    await this.rbacRequest("DELETE", path, "Failed to delete role");
  }

  async fetchUserRoles(userId: string): Promise<UserRbacRoles> {
    const path = `/api/users/${encodeURIComponent(userId)}/roles`;
    return this.rbacRequest("GET", path, "Failed to fetch the person's roles");
  }

  /**
   * Replaces the person's roles: exactly one main role plus any extras, by name.
   * Fails with `roles_changed` when the person no longer holds `expected`.
   */
  async setUserRoles(userId: string, roles: string[], expected: string[]): Promise<UserRbacRoles> {
    const path = `/api/users/${encodeURIComponent(userId)}/roles`;
    const body = { roles, expected };
    return this.rbacRequest("PUT", path, "Failed to save the person's roles", body);
  }

  /** The thrown message is the server's own when it sends one. */
  private async rbacRequest<T>(
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
    path: string,
    failure: string,
    body?: unknown,
  ): Promise<T> {
    const res = await fetch(`${this.getBaseUrl()}${path}`, {
      method,
      headers: this.getHeaders(),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) {
      const error = (await res.json().catch(() => null)) as { error?: string } | null;
      throw new Error(error?.error ?? `${failure}: ${res.status}`);
    }
    return (await res.json()) as T;
  }

  async revokeUserToken(id: string, tokenId: string): Promise<User> {
    const url = `${this.getBaseUrl()}/api/users/${encodeURIComponent(
      id,
    )}/mcp-tokens/${encodeURIComponent(tokenId)}`;
    const res = await fetch(url, { method: "DELETE", headers: this.getHeaders() });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "Failed to revoke token" }));
      throw new Error(err.error || `Failed to revoke token: ${res.status}`);
    }
    const body = (await res.json()) as UserResponse;
    return body.user;
  }

  async addUserIdentity(id: string, ident: UserIdentity): Promise<UserIdentity[]> {
    const url = `${this.getBaseUrl()}/api/users/${encodeURIComponent(id)}/identities`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(ident),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "Failed to link identity" }));
      throw new Error(err.error || `Failed to link identity: ${res.status}`);
    }
    const body = (await res.json()) as IdentitiesResponse;
    return body.identities;
  }

  async removeUserIdentity(id: string, kind: string, externalId: string): Promise<UserIdentity[]> {
    const url = `${this.getBaseUrl()}/api/users/${encodeURIComponent(id)}/identities/${encodeURIComponent(
      kind,
    )}/${encodeURIComponent(externalId)}`;
    const res = await fetch(url, {
      method: "DELETE",
      headers: this.getHeaders(),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "Failed to unlink identity" }));
      throw new Error(err.error || `Failed to unlink identity: ${res.status}`);
    }
    const body = (await res.json()) as IdentitiesResponse;
    return body.identities;
  }

  async listUserEvents(
    id: string,
    opts?: { limit?: number; before?: string },
  ): Promise<IdentityEvent[]> {
    const qs = new URLSearchParams();
    if (opts?.limit !== undefined) qs.set("limit", String(opts.limit));
    if (opts?.before) qs.set("before", opts.before);
    const q = qs.toString();
    const url = `${this.getBaseUrl()}/api/users/${encodeURIComponent(id)}/events${q ? `?${q}` : ""}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch user events: ${res.status}`);
    const body = (await res.json()) as IdentityEventsResponse;
    return body.events;
  }

  /** Queues the merge (202). Poll `getUserMergeJob` until `status` is done or failed. */
  async mergeUsers(targetId: string, sourceUserId: string): Promise<UserMergeJob> {
    const url = `${this.getBaseUrl()}/api/users/${encodeURIComponent(targetId)}/merge`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify({ sourceUserId }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "Failed to merge users" }));
      throw new Error(err.error || `Failed to merge users: ${res.status}`);
    }
    const body = (await res.json()) as UserMergeJobResponse;
    return body.job;
  }

  async getUserMergeJob(jobId: string): Promise<UserMergeJob> {
    const url = `${this.getBaseUrl()}/api/users/merge-jobs/${encodeURIComponent(jobId)}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch merge job: ${res.status}`);
    const body = (await res.json()) as UserMergeJobResponse;
    return body.job;
  }

  async listUnmapped(opts?: {
    kind?: string;
    limit?: number;
    dismissed?: boolean;
    includeBots?: boolean;
  }): Promise<UnmappedIdentity[]> {
    const qs = new URLSearchParams();
    if (opts?.kind) qs.set("kind", opts.kind);
    if (opts?.limit !== undefined) qs.set("limit", String(opts.limit));
    if (opts?.dismissed) qs.set("dismissed", "true");
    if (opts?.includeBots) qs.set("includeBots", "true");
    const q = qs.toString();
    const url = `${this.getBaseUrl()}/api/users/unmapped${q ? `?${q}` : ""}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch unmapped identities: ${res.status}`);
    const body = (await res.json()) as UnmappedResponse;
    return body.unmapped;
  }

  /** `action` is `dismiss` (hide and stop recording, links nothing) or `restore` (undo). */
  async setUnmappedDismissed(
    action: "dismiss" | "restore",
    identities: UnmappedIdentityRef[],
  ): Promise<void> {
    const res = await fetch(`${this.getBaseUrl()}/api/users/unmapped/${action}`, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify({ identities }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `Failed to ${action} unmapped identities: ${res.status}`);
    }
  }

  async resolveUnmapped(
    kind: string,
    externalId: string,
    body: ResolveUnmappedInput,
  ): Promise<User> {
    const url = `${this.getBaseUrl()}/api/users/unmapped/${encodeURIComponent(
      kind,
    )}/${encodeURIComponent(externalId)}/resolve`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "Failed to resolve unmapped" }));
      throw new Error(err.error || `Failed to resolve unmapped: ${res.status}`);
    }
    const data = (await res.json()) as UserResponse;
    return data.user;
  }

  async getChatSdkStatus(): Promise<ChatSdkStatusResponse> {
    const url = `${this.getBaseUrl()}/api/integrations/chat/status`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch Chat SDK status: ${res.status}`);
    return (await res.json()) as ChatSdkStatusResponse;
  }

  async registerChatSdkTelegramWebhook(): Promise<ChatSdkTelegramWebhookResponse> {
    const url = `${this.getBaseUrl()}/api/integrations/chat/telegram/register-webhook`;
    const res = await fetch(url, { method: "POST", headers: this.getHeaders(), body: "{}" });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "" }));
      throw new Error(err.error || `Failed to register the Telegram webhook: ${res.status}`);
    }
    return (await res.json()) as ChatSdkTelegramWebhookResponse;
  }

  async getMcpUserConfig(): Promise<McpUserConfigResponse> {
    const url = `${this.getBaseUrl()}/api/integrations/mcp-user/config`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch MCP user config: ${res.status}`);
    return (await res.json()) as McpUserConfigResponse;
  }

  // ─── Sessions (Phase 4 ≥1.76.0) ───────────────────────────────────────────

  async listSessions(opts?: {
    limit?: number;
    offset?: number;
    /** Filter root-task source. Empty / undefined → all sources. */
    source?: string[];
    /** Case-insensitive substring match against the root task's text. */
    q?: string;
    /** When set, restrict results to sessions owned by this user. NULL rows are excluded. */
    requestedByUserId?: string;
    /** Root tasks whose `contextKey` starts with this prefix (≥1.157.1). */
    contextKeyPrefix?: string;
    /**
     * `mine`: sessions the caller owns. `shared`: someone else's sessions
     * shared with the caller or everyone. `tree`: the sessions that
     * `GET /api/session-tree` counts (mine plus shared with me, no ownerless
     * roots), so list totals match the tree. Omit for every session the
     * caller can open. Session sharing servers only (`SESSION_SHARING_MIN_VERSION`).
     */
    scope?: "mine" | "shared" | "tree";
    /** With `scope=tree`: `all` adds machine-started runs to the Mine default (sessions v2). */
    show?: "all";
    /** With `scope=tree`: comma-joined root sources to keep, empty for none (sessions v2). */
    showSource?: string;
    /** Asset key prefix, subgroups included (sessions v2). */
    keyPrefix?: string;
    /** Exactly this group, not its subgroups (sessions v2). */
    groupKey?: string;
    /** Only these root task ids, in any read state (the sidebar's starred sessions). */
    ids?: string[];
    /** Sessions in no group: `shared/` or the viewer's `personal/<id>/` (sessions v2). */
    noGroup?: boolean;
    /** Read-state section (sessions v2). */
    triage?: SessionTriageFilter;
    /** Latest chain status, or `needs` for "Needs you" (sessions v2). */
    status?: SessionStatusFilter;
    /** A requester anywhere in the chain, or a share user (sessions v2). */
    withUserId?: string;
  }): Promise<SessionsListResponse> {
    const params = new URLSearchParams();
    if (opts?.limit != null) params.set("limit", String(opts.limit));
    if (opts?.offset != null) params.set("offset", String(opts.offset));
    if (opts?.source && opts.source.length > 0) params.set("source", opts.source.join(","));
    if (opts?.q && opts.q.length > 0) params.set("q", opts.q);
    if (opts?.requestedByUserId) params.set("requestedByUserId", opts.requestedByUserId);
    if (opts?.contextKeyPrefix) params.set("contextKeyPrefix", opts.contextKeyPrefix);
    if (opts?.scope) params.set("scope", opts.scope);
    if (opts?.show) params.set("show", opts.show);
    if (opts?.showSource !== undefined) params.set("showSource", opts.showSource);
    if (opts?.keyPrefix) params.set("keyPrefix", opts.keyPrefix);
    if (opts?.groupKey) params.set("groupKey", opts.groupKey);
    if (opts?.ids) params.set("ids", opts.ids.join(","));
    if (opts?.noGroup) params.set("noGroup", "true");
    if (opts?.triage) params.set("triage", opts.triage);
    if (opts?.status) params.set("status", opts.status);
    if (opts?.withUserId) params.set("withUserId", opts.withUserId);
    const qs = params.toString();
    const url = `${this.getBaseUrl()}/api/sessions${qs ? `?${qs}` : ""}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to list sessions: ${res.status}`);
    return (await res.json()) as SessionsListResponse;
  }

  /** Every visible session group with its counts, plus the Inbox, Later, Done, and No group counts. */
  async getSessionTree(opts?: { show?: "all"; showSource?: string }): Promise<SessionTreeResponse> {
    const params = new URLSearchParams();
    if (opts?.show) params.set("show", opts.show);
    if (opts?.showSource !== undefined) params.set("showSource", opts.showSource);
    const qs = params.toString();
    const url = `${this.getBaseUrl()}/api/session-tree${qs ? `?${qs}` : ""}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to load the session tree: ${res.status}`);
    return (await res.json()) as SessionTreeResponse;
  }

  /**
   * "Select all N": Done, back to the Inbox, read, or unread for every
   * session of one sidebar list (Inbox, Later, Done, No group, or a group),
   * with the same filter as the list. Needs a picked user.
   */
  async triageSessionList(body: {
    action: "done" | "inbox" | "read" | "unread";
    triage?: "inbox" | "working" | "later" | "done";
    noGroup?: boolean;
    groupKey?: string;
    /** A source group with its nested threads. */
    keyPrefix?: string;
    show?: "all";
    showSource?: string[];
    /** Sessions to leave out: rows unchecked after "Select all N". */
    exceptIds?: string[];
  }): Promise<{ updated: number }> {
    const url = `${this.getBaseUrl()}/api/session-triage`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const error = (await res.json().catch(() => null)) as { error?: string } | null;
      throw new Error(error?.error ?? `Failed to update the sessions: ${res.status}`);
    }
    return (await res.json()) as { updated: number };
  }

  /**
   * Move up to 200 sessions (each with its whole chain) into a group, or to
   * no group with `groupKey: null`. Sessions the caller may not move come
   * back in `skipped`. The error carries the server's message (403, 409).
   */
  async moveSessions(rootTaskIds: string[], groupKey: string | null): Promise<SessionMoveResult> {
    const url = `${this.getBaseUrl()}/api/session-moves`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify({ rootTaskIds, groupKey }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      throw new Error(body?.error ?? `Failed to move sessions: ${res.status}`);
    }
    return (await res.json()) as SessionMoveResult;
  }

  /**
   * Rename (`to` = new prefix) or delete (`to: null`) a group. One call moves
   * up to 200 sessions. Repeat it while `remaining > 0`.
   */
  async moveSessionPrefix(from: string, to: string | null): Promise<SessionPrefixMoveResult> {
    const url = `${this.getBaseUrl()}/api/session-moves/prefix`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify({ from, to }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      throw new Error(body?.error ?? `Failed to move the group: ${res.status}`);
    }
    return (await res.json()) as SessionPrefixMoveResult;
  }

  async deleteSession(rootTaskId: string): Promise<void> {
    const res = await fetch(`${this.getBaseUrl()}/api/sessions/${encodeURIComponent(rootTaskId)}`, {
      method: "DELETE",
      headers: this.getHeaders(),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      throw new Error(body?.error ?? `Failed to delete session (${res.status})`);
    }
  }

  /** The error carries the HTTP `status` (403: the caller has no access to this session). */
  async getSession(rootTaskId: string, view?: "core"): Promise<SessionDetailResponse> {
    const url = `${this.getBaseUrl()}/api/sessions/${encodeURIComponent(rootTaskId)}${view ? `?view=${view}` : ""}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) {
      throw Object.assign(new Error(`Failed to fetch session: ${res.status}`), {
        status: res.status,
      });
    }
    return res.json();
  }

  /** What `getSession(id, "core")` leaves out, for every task of the session in one request. */
  async getSessionExtras(rootTaskId: string): Promise<SessionExtrasResponse> {
    const url = `${this.getBaseUrl()}/api/sessions/${encodeURIComponent(rootTaskId)}/extras`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to fetch session extras: ${res.status}`);
    return res.json();
  }

  /**
   * Active shares of a session. `null` on 404: the API predates session
   * sharing, so the UI hides the Share button.
   */
  async getSessionShares(rootTaskId: string): Promise<SessionShares | null> {
    const url = `${this.getBaseUrl()}/api/sessions/${encodeURIComponent(rootTaskId)}/shares`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Failed to fetch session shares: ${res.status}`);
    return (await res.json()) as SessionShares;
  }

  /** Replace a session's shares (owner only). Users left out are revoked. */
  async putSessionShares(rootTaskId: string, input: SessionSharesInput): Promise<SessionShares> {
    const url = `${this.getBaseUrl()}/api/sessions/${encodeURIComponent(rootTaskId)}/shares`;
    const res = await fetch(url, {
      method: "PUT",
      headers: this.getHeaders(),
      body: JSON.stringify(input),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      throw new Error(body?.error ?? `Failed to update session shares: ${res.status}`);
    }
    return (await res.json()) as SessionShares;
  }

  /** Set (non-empty string) or clear (`null`) a session's custom display title. */
  async updateTaskTitle(id: string, title: string | null): Promise<AgentTask> {
    const url = `${this.getBaseUrl()}/api/tasks/${encodeURIComponent(id)}/title`;
    const res = await fetch(url, {
      method: "PATCH",
      headers: this.getHeaders(),
      body: JSON.stringify({ title }),
    });
    if (!res.ok) throw new Error(`Failed to update task title: ${res.status}`);
    const data = (await res.json()) as { task: AgentTask };
    return data.task;
  }

  /** Add and remove task tags. A tag in both lists is removed. */
  async updateTaskTags(
    id: string,
    change: { add?: string[]; remove?: string[] },
  ): Promise<AgentTask> {
    const url = `${this.getBaseUrl()}/api/tasks/${encodeURIComponent(id)}/tags`;
    const res = await fetch(url, {
      method: "PATCH",
      headers: this.getHeaders(),
      body: JSON.stringify(change),
    });
    if (!res.ok) throw new Error(`Failed to update task tags: ${res.status}`);
    const data = (await res.json()) as { task: AgentTask };
    return data.task;
  }

  // ─── Task Templates (Phase 6 ≥1.76.0) ─────────────────────────────────────

  async listTaskTemplates(opts?: {
    category?: string;
    /** v2 hook — v1 callers always pass `kind=task` (or omit). */
    kind?: TaskTemplateKind;
    query?: string;
  }): Promise<TaskTemplate[]> {
    const params = new URLSearchParams();
    if (opts?.category) params.set("category", opts.category);
    if (opts?.kind) params.set("kind", opts.kind);
    if (opts?.query) params.set("query", opts.query);
    const qs = params.toString();
    const url = `${this.getBaseUrl()}/api/task-templates${qs ? `?${qs}` : ""}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to list task templates: ${res.status}`);
    const data = (await res.json()) as TaskTemplatesResponse;
    return data.templates;
  }

  /** One shelf of the inbox of the current person. The queue is what waits for them. */
  async fetchInbox(shelf: InboxShelf): Promise<InboxResponse> {
    const url = `${this.getBaseUrl()}/api/inbox?shelf=${shelf}&limit=200`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to load the inbox: ${res.status}`);
    return res.json();
  }

  /**
   * What left the inbox. With `q`, only what has all its words. Null when there is no such route, as
   * on an older API server.
   */
  async fetchInboxHistory(
    cursor?: string,
    q?: string,
    signal?: AbortSignal,
  ): Promise<InboxHistoryResponse | null> {
    const query = new URLSearchParams({ ...(cursor && { cursor }), ...(q && { q }) });
    const url = `${this.getBaseUrl()}/api/inbox/history?${query}`;
    const res = await fetch(url, { headers: this.getHeaders(), signal });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Failed to load the history of the inbox: ${res.status}`);
    return res.json();
  }

  /**
   * What happened around an item of the inbox, or with `ended` also of its history. `itemId` is
   * `<kind>:<id>`. Null when it is not there.
   */
  async fetchInboxStory(itemId: string, ended: boolean): Promise<InboxStory | null> {
    const cut = itemId.indexOf(":");
    const path = `${itemId.slice(0, cut)}/${encodeURIComponent(itemId.slice(cut + 1))}`;
    const query = ended ? "?ended=true" : "";
    const res = await fetch(`${this.getBaseUrl()}/api/inbox/items/${path}${query}`, {
      headers: this.getHeaders(),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Failed to load the inbox item: ${res.status}`);
    return res.json();
  }

  // ─── Inbox State (Phase 6 ≥1.76.0) ────────────────────────────────────────

  async listInboxState(opts: {
    userId: string;
    status?: InboxItemStatus;
    itemType?: InboxItemType;
  }): Promise<InboxItemState[]> {
    const params = new URLSearchParams();
    params.set("userId", opts.userId);
    if (opts.status) params.set("status", opts.status);
    if (opts.itemType) params.set("itemType", opts.itemType);
    const url = `${this.getBaseUrl()}/api/inbox-state?${params.toString()}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to list inbox state: ${res.status}`);
    const data = (await res.json()) as InboxStateResponse;
    return data.items;
  }

  async patchInboxState(body: {
    userId: string;
    itemType: InboxItemType;
    itemId: string;
    status: InboxItemStatus;
    /** ISO 8601 datetime; required when status === "snoozed". */
    snoozeUntil?: string;
    /** ISO 8601 datetime; first-viewed marker, sticky server-side. */
    readAt?: string;
    /** ISO 8601 read cursor. Omit to keep it, `null` clears it. */
    lastReadAt?: string | null;
  }): Promise<InboxItemState> {
    const url = `${this.getBaseUrl()}/api/inbox-state`;
    const res = await fetch(url, {
      method: "PATCH",
      headers: this.getHeaders(),
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "Failed to update inbox state" }));
      throw new Error(err.error || `Failed to update inbox state: ${res.status}`);
    }
    const data = (await res.json()) as InboxStateUpsertResponse;
    return data.item;
  }

  /** Upsert 1 to 200 rows for one user in one transaction (`PATCH /api/inbox-state/bulk`). */
  async patchInboxStateBulk(body: {
    userId: string;
    items: Array<{
      itemType: InboxItemType;
      itemId: string;
      status: InboxItemStatus;
      snoozeUntil?: string;
      readAt?: string;
      lastReadAt?: string | null;
    }>;
  }): Promise<InboxItemState[]> {
    const url = `${this.getBaseUrl()}/api/inbox-state/bulk`;
    const res = await fetch(url, {
      method: "PATCH",
      headers: this.getHeaders(),
      ...lasting(body),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "Failed to update inbox state" }));
      throw new Error(err.error || `Failed to update inbox state: ${res.status}`);
    }
    const data = (await res.json()) as InboxStateResponse;
    return data.items;
  }

  // ─── Dashboard telemetry ──────────────────────────────────────────────────

  /** Relay one catalogued dashboard event. The API drops it when telemetry is off. */
  async sendUiEvent(event: string, properties: Record<string, unknown>): Promise<void> {
    const url = `${this.getBaseUrl()}/api/telemetry/ui-event`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify({ event, properties }),
    });
    if (!res.ok) throw new Error(`Failed to send telemetry event: ${res.status}`);
  }

  /** Turn telemetry on and apply it to the running server. */
  async enableTelemetry(via: TelemetryEnableVia): Promise<{ enabled: boolean }> {
    const url = `${this.getBaseUrl()}/api/telemetry/enable`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify({ via }),
    });
    if (!res.ok) throw new Error(`Failed to turn telemetry on: ${res.status}`);
    return (await res.json()) as { enabled: boolean };
  }

  /** Grant (with a contact email) or revoke the "used by" logo consent. */
  async setUsedByConsent(
    input: UsedByConsentInput,
  ): Promise<{ granted: boolean; changedAt: string }> {
    const url = `${this.getBaseUrl()}/api/used-by`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(input),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "" }));
      throw new Error(err.error || `Failed to update the consent: ${res.status}`);
    }
    return (await res.json()) as { granted: boolean; changedAt: string };
  }

  async fetchImprovements(): Promise<ImprovementsResponse> {
    const res = await fetch(`${this.getBaseUrl()}/api/improvements`, {
      headers: this.getHeaders(),
    });
    if (!res.ok) throw new Error(`Failed to load improvements: ${res.status}`);
    return (await res.json()) as ImprovementsResponse;
  }

  private async improvementWrite(path: string, body: unknown): Promise<Improvement> {
    const res = await fetch(`${this.getBaseUrl()}${path}`, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(body ?? {}),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "" }));
      throw new Error(err.error || `Improvement request failed: ${res.status}`);
    }
    return ((await res.json()) as { improvement: Improvement }).improvement;
  }

  /** Draft an improvement, or approve and send it in one call with `sendNow`. */
  submitImprovement(input: SubmitImprovementInput): Promise<Improvement> {
    return this.improvementWrite("/api/improvements", input);
  }

  approveImprovement(id: string, email: string): Promise<Improvement> {
    return this.improvementWrite(`/api/improvements/${encodeURIComponent(id)}/approve`, { email });
  }

  discardImprovement(id: string): Promise<Improvement> {
    return this.improvementWrite(`/api/improvements/${encodeURIComponent(id)}/discard`, {});
  }

  /** Whether this install can join, or is in, the public agent-swarm.dev ranking. */
  async getRanking(): Promise<RankingState> {
    const url = `${this.getBaseUrl()}/api/ranking`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to load the ranking state: ${res.status}`);
    return (await res.json()) as RankingState;
  }

  /** Opt into the public ranking. Returns the stored listing. */
  async rankingOptIn(form: RankingForm): Promise<RankingOptIn> {
    const url = `${this.getBaseUrl()}/api/ranking/opt-in`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(form),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "" }));
      throw new Error(err.message || err.error || `Failed to opt in: ${res.status}`);
    }
    return (await res.json()) as RankingOptIn;
  }

  /** Leave the public ranking. */
  async rankingOptOut(): Promise<{ enabled: false }> {
    const url = `${this.getBaseUrl()}/api/ranking/opt-out`;
    const res = await fetch(url, { method: "POST", headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to leave the ranking: ${res.status}`);
    return (await res.json()) as { enabled: false };
  }

  /**
   * Modelled saving of one workflow or script (`target`), or of every workflow
   * or script with runs in the window (`{ kind }`), from the hourly rollup.
   */
  async getSavingsJobs(
    target: SavingsTarget | { kind: "workflow" | "script" },
    opts: { days?: 7 | 30 | 90; tier?: SavingsTier; components?: boolean } = {},
  ): Promise<SavingsJobsResponse> {
    const res = await fetch(
      `${this.getBaseUrl()}/api/savings/jobs?${savingsParams(target, opts)}`,
      { headers: this.getHeaders() },
    );
    if (!res.ok) throw new Error(`Failed to load savings: ${res.status}`);
    return (await res.json()) as SavingsJobsResponse;
  }

  /**
   * The saving of one schedule (`{ scheduleId }`) or of every schedule
   * (`{ kind: "schedule" }`): its workflow or script target's row, or the
   * measured spend of an agent-task schedule.
   */
  async getSavingsSchedules(
    target: { scheduleId: string } | { kind: "schedule" },
    opts: { days?: 7 | 30 | 90; tier?: SavingsTier } = {},
  ): Promise<SavingsScheduleResponse> {
    const res = await fetch(
      `${this.getBaseUrl()}/api/savings/jobs?${savingsParams(target, opts)}`,
      { headers: this.getHeaders() },
    );
    if (!res.ok) throw new Error(`Failed to load schedule savings: ${res.status}`);
    return (await res.json()) as SavingsScheduleResponse;
  }

  /**
   * The modelled saving of one workflow or script per UTC day, from the same
   * rollup as `getSavingsJobs`; with no target, of the whole fleet.
   */
  async getSavingsDaily(
    target: SavingsTarget | undefined,
    opts: { days?: 7 | 30 | 90; tier?: SavingsTier } = {},
  ): Promise<SavingsDailyResponse> {
    const res = await fetch(
      `${this.getBaseUrl()}/api/savings/daily?${savingsParams(target ?? {}, opts)}`,
      { headers: this.getHeaders() },
    );
    if (!res.ok) throw new Error(`Failed to load daily savings: ${res.status}`);
    return (await res.json()) as SavingsDailyResponse;
  }

  /** The fleet's modelled saving, spend and assumptions, from the savings rollup. */
  async getSavingsSummary(
    opts: { days?: 7 | 30 | 90; tier?: SavingsTier } = {},
  ): Promise<SavingsSummaryResponse> {
    const res = await fetch(`${this.getBaseUrl()}/api/savings/summary?${savingsParams({}, opts)}`, {
      headers: this.getHeaders(),
    });
    if (!res.ok) throw new Error(`Failed to load the savings summary: ${res.status}`);
    return (await res.json()) as SavingsSummaryResponse;
  }

  /** This swarm against similar swarms (fleet percentiles from the telemetry proxy). */
  async getFleetBenchmark(): Promise<FleetBenchmarkResponse> {
    const url = `${this.getBaseUrl()}/api/fleet-benchmark`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to load the fleet benchmark: ${res.status}`);
    return (await res.json()) as FleetBenchmarkResponse;
  }

  // ─── Credential-Missing Agents (Phase 6 ≥1.76.0) ──────────────────────────

  async listCredentialMissingAgents(): Promise<CredentialMissingAgent[]> {
    const url = `${this.getBaseUrl()}/api/agents/credential-status?status=waiting_for_credentials`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`Failed to list credential-missing agents: ${res.status}`);
    const data = (await res.json()) as CredentialMissingAgentsResponse;
    return data.agents;
  }

  // ─── Pages (DB-backed artifacts, step-6) ──────────────────────────────────

  /**
   * Resolve the absolute API URL for cookie-bearing page calls. Unlike
   * `getBaseUrl()` (which returns "" in dev so Vite's proxy can rewrite
   * `/api/*`), the page-session cookie MUST be set on the API origin
   * (`http://localhost:3013` in dev), so we always need an absolute URL.
   * Falls back to the dev API origin when no connection is configured.
   */
  private getAbsoluteApiUrl(): string {
    const config = getConfig();
    return (config.apiUrl || "http://localhost:3013").replace(/\/+$/, "");
  }

  /**
   * Fetch the current head metadata for a page from `GET /p/:id.json`. The
   * call uses `credentials: 'include'` so that a previously-minted
   * `page_session_<id>` cookie (from `launchPage` or the password flow) travels
   * cross-origin. The bearer header is harmless for `public` pages and
   * required by nothing on this route — but we include it for parity with
   * the rest of the client and to avoid blank-creds edge cases in browser
   * extensions that hide cookies.
   *
   * Throws `Error` with the status code in the message on a non-OK response.
   * Callers (see `useArtifactPage`) inspect the status string to decide
   * whether to attempt a `launchPage` retry.
   */
  async fetchPageMetadata(id: string): Promise<PageMetadata> {
    const url = `${this.getAbsoluteApiUrl()}/p/${encodeURIComponent(id)}.json`;
    const res = await fetch(url, {
      headers: this.getHeaders(),
      credentials: "include",
    });
    if (!res.ok) {
      // Read the body so callers can branch on the server's hint without
      // doing a second round-trip (e.g. password pages return 401 with
      // body `{error: "password required"}`; the retry path uses that to
      // short-circuit instead of calling /launch which always 400s for
      // password mode).
      let bodyText = "";
      try {
        bodyText = await res.text();
      } catch {
        /* ignore */
      }
      const err = new Error(`fetchPageMetadata ${id}: ${res.status}`) as Error & {
        status?: number;
        bodyText?: string;
      };
      err.status = res.status;
      err.bodyText = bodyText;
      throw err;
    }
    return res.json();
  }

  /**
   * Mint a `page_session_<id>` cookie via `POST /api/pages/:id/launch`. Requires
   * the API bearer (auth lives in the global gate) AND `credentials:
   * 'include'` so the browser commits the returned `Set-Cookie` header to
   * the API origin. The endpoint returns 204 on success.
   *
   * Server returns 400 (`"use ?key= or Basic auth on /p/:id directly"`) for
   * password-mode pages — caller should surface a "open in new tab" affordance
   * when this fires, since password unlock must happen in the iframe load itself.
   *
   * Throws `Error` with the status code in the message on a non-OK response.
   */
  async launchPage(id: string): Promise<void> {
    const url = `${this.getAbsoluteApiUrl()}/api/pages/${encodeURIComponent(id)}/launch`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      credentials: "include",
    });
    if (!res.ok) throw new Error(`launchPage ${id}: ${res.status}`);
  }

  /**
   * Send the feedback overlay's element comments for a page (bearer-authed).
   * The page iframe hands the comments to the SPA over postMessage, so the
   * page itself never needs a viewer session to submit them.
   */
  async sendPageFeedback(id: string, payload: PageFeedbackPayload): Promise<PageFeedbackResult> {
    const url = `${this.getBaseUrl()}/api/pages/${encodeURIComponent(id)}/feedback`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      let detail = "";
      try {
        detail = ((await res.json()) as { error?: string }).error ?? "";
      } catch {
        /* ignore */
      }
      throw new Error(`sendPageFeedback ${id}: ${res.status}${detail ? ` (${detail})` : ""}`);
    }
    return res.json();
  }

  /**
   * List DB-backed pages. Bearer-authed (uses the standard `getHeaders()`,
   * no cookie required). Supplying `agentId` narrows to a single creator —
   * used by the SPA's "My pages only" toggle. `limit` defaults to 50 server-
   * side, capped at 500.
   */
  /**
   * Fetch the canonical Page row from `/api/pages/:id` (bearer-authed) — returns
   * title/slug/description/agentId/auth + body for any page regardless of authMode.
   * Used by breadcrumbs + the detail-page sidebar where we want the title without
   * going through the page-session cookie dance.
   */
  async getPage(id: string): Promise<PageListItem & { body: string }> {
    const url = `${this.getBaseUrl()}/api/pages/${encodeURIComponent(id)}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`getPage ${id}: ${res.status}`);
    return res.json();
  }

  /**
   * A page's list row without its body (`/api/pages/:id/meta`), for views that show its title.
   * An API older than that route answers 404 for every id, so a 404 falls back to the full read.
   */
  async getPageMeta(id: string): Promise<Omit<PageListItem, "body">> {
    const url = `${this.getBaseUrl()}/api/pages/${encodeURIComponent(id)}/meta`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (res.status === 404) return toPageMeta(await this.getPage(id));
    if (!res.ok) throw new Error(`getPageMeta ${id}: ${res.status}`);
    return toPageMeta(await res.json());
  }

  /** The Open Graph preview of an external link, fetched and cached by the API. */
  async getLinkPreview(url: string): Promise<LinkPreview> {
    const res = await fetch(
      `${this.getBaseUrl()}/api/link-preview?url=${encodeURIComponent(url)}`,
      { headers: this.getHeaders() },
    );
    if (!res.ok) throw new Error(`getLinkPreview: ${res.status}`);
    return res.json();
  }

  /** `POST /api/vcs/link-states`: one state per ref, in order. */
  async getVcsLinkStates(refs: VcsRef[]): Promise<VcsLinkState[]> {
    const res = await this.fetchApi("/api/vcs/link-states", {
      method: "POST",
      body: JSON.stringify({ refs }),
    });
    if (!res.ok) throw new Error(`getVcsLinkStates: ${res.status}`);
    return ((await res.json()) as { states: VcsLinkState[] }).states;
  }

  async resolvePage(slug: string): Promise<PageListItem & { body: string }> {
    const params = new URLSearchParams({ slug });
    const url = `${this.getBaseUrl()}/api/pages/resolve?${params.toString()}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`resolvePage ${slug}: ${res.status}`);
    return res.json();
  }

  async listPages(opts?: {
    agentId?: string;
    key?: string;
    keyPrefix?: string;
    limit?: number;
    offset?: number;
  }): Promise<PagesListResponse> {
    const params = new URLSearchParams();
    if (opts?.agentId) params.set("agentId", opts.agentId);
    if (opts?.key) params.set("key", opts.key);
    if (opts?.keyPrefix) params.set("keyPrefix", opts.keyPrefix);
    if (opts?.limit !== undefined) params.set("limit", String(opts.limit));
    if (opts?.offset !== undefined) params.set("offset", String(opts.offset));
    const qs = params.toString();
    const url = `${this.getBaseUrl()}/api/pages${qs ? `?${qs}` : ""}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`listPages: ${res.status}`);
    return res.json();
  }

  async listAssets(opts?: {
    keyPrefix?: string;
    types?: AssetEntityType[];
    limit?: number;
  }): Promise<{ assets: AssetSummary[]; count: number }> {
    const params = new URLSearchParams();
    if (opts?.keyPrefix) params.set("keyPrefix", opts.keyPrefix);
    if (opts?.types?.length) params.set("types", opts.types.join(","));
    if (opts?.limit !== undefined) params.set("limit", String(opts.limit));
    const qs = params.toString();
    const url = `${this.getBaseUrl()}/api/assets${qs ? `?${qs}` : ""}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`listAssets: ${res.status}`);
    return res.json();
  }

  async auditAssetKeys(): Promise<AssetKeyAuditResult> {
    const url = `${this.getBaseUrl()}/api/assets/key-audit`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`auditAssetKeys: ${res.status}`);
    return res.json();
  }

  async moveAsset(
    entityType: AssetEntityType,
    id: string,
    key: string,
  ): Promise<{ entityType: AssetEntityType; id: string; key: string }> {
    const url = `${this.getBaseUrl()}/api/assets/${entityType}/${encodeURIComponent(id)}/key`;
    const res = await fetch(url, {
      method: "PATCH",
      headers: this.getHeaders(),
      body: JSON.stringify({ key }),
    });
    if (!res.ok) throw new Error(`moveAsset: ${res.status}`);
    return res.json();
  }

  async registerAssetMapping(data: {
    providerId: string;
    orgId?: string;
    driveId?: string;
    providerKey: string;
    key?: string;
  }): Promise<AssetKeyMapping> {
    const url = `${this.getBaseUrl()}/api/assets/mappings`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(data),
    });
    if (!res.ok) throw new Error(`registerAssetMapping: ${res.status}`);
    return res.json();
  }

  /** The post-onboarding checklist for the picked user (swarm items plus their own). */
  async getChecklist(): Promise<ChecklistResponse> {
    const res = await fetch(`${this.getBaseUrl()}/api/checklist`, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`getChecklist: ${res.status}`);
    return res.json();
  }

  private async checklistWrite(
    method: "POST" | "PATCH",
    path: string,
    body: unknown,
  ): Promise<ChecklistItem> {
    const res = await fetch(`${this.getBaseUrl()}${path}`, {
      method,
      headers: this.getHeaders(),
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "" }));
      throw new Error(err.error || `Checklist update failed: ${res.status}`);
    }
    return ((await res.json()) as { item: ChecklistItem }).item;
  }

  addChecklistItem(body: ChecklistAddRequest): Promise<ChecklistItem> {
    return this.checklistWrite("POST", "/api/checklist/items", body);
  }

  updateChecklistItem(id: string, body: ChecklistUpdateRequest): Promise<ChecklistItem> {
    return this.checklistWrite("PATCH", `/api/checklist/items/${encodeURIComponent(id)}`, body);
  }

  async listFavorites(opts?: {
    itemType?: FavoriteItemType;
    itemIds?: string[];
  }): Promise<FavoritesResponse> {
    const params = new URLSearchParams();
    if (opts?.itemType) params.set("itemType", opts.itemType);
    if (opts?.itemIds && opts.itemIds.length > 0) params.set("itemIds", opts.itemIds.join(","));
    const qs = params.toString();
    const url = `${this.getBaseUrl()}/api/favorites${qs ? `?${qs}` : ""}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`listFavorites: ${res.status}`);
    return res.json();
  }

  async setFavorite(body: {
    itemType: FavoriteItemType;
    itemId: string;
    favorite: boolean;
  }): Promise<FavoriteSetResponse> {
    const url = `${this.getBaseUrl()}/api/favorites`;
    const res = await fetch(url, {
      method: "PUT",
      headers: this.getHeaders(),
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`setFavorite: ${res.status}`);
    return res.json();
  }

  async listMetrics(opts?: {
    agentId?: string;
    limit?: number;
    offset?: number;
    fields?: "full" | "slim";
  }): Promise<MetricsListResponse> {
    const params = new URLSearchParams();
    if (opts?.agentId) params.set("agentId", opts.agentId);
    if (opts?.limit !== undefined) params.set("limit", String(opts.limit));
    if (opts?.offset !== undefined) params.set("offset", String(opts.offset));
    if (opts?.fields) params.set("fields", opts.fields);
    const qs = params.toString();
    const url = `${this.getBaseUrl()}/api/metrics/definitions${qs ? `?${qs}` : ""}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`listMetrics: ${res.status}`);
    return res.json();
  }

  async getMetric(id: string): Promise<Metric> {
    const url = `${this.getBaseUrl()}/api/metrics/definitions/${encodeURIComponent(id)}`;
    const res = await fetch(url, { headers: this.getHeaders() });
    if (!res.ok) throw new Error(`getMetric ${id}: ${res.status}`);
    return res.json();
  }

  async createMetric(input: MetricSaveInput): Promise<MetricSaveResponse> {
    const url = `${this.getBaseUrl()}/api/metrics/definitions`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify(input),
    });
    if (!res.ok) throw new Error(`createMetric: ${res.status}`);
    return res.json();
  }

  async updateMetric(id: string, input: Partial<MetricSaveInput>): Promise<MetricSaveResponse> {
    const url = `${this.getBaseUrl()}/api/metrics/definitions/${encodeURIComponent(id)}`;
    const res = await fetch(url, {
      method: "PUT",
      headers: this.getHeaders(),
      body: JSON.stringify(input),
    });
    if (!res.ok) throw new Error(`updateMetric ${id}: ${res.status}`);
    return res.json();
  }

  async runMetric(
    id: string,
    variables?: Record<string, import("./types").MetricParam>,
  ): Promise<MetricRunResult> {
    const url = `${this.getBaseUrl()}/api/metrics/definitions/${encodeURIComponent(id)}/run`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify({ variables: variables ?? {} }),
    });
    if (!res.ok) throw new Error(`runMetric ${id}: ${res.status}`);
    return res.json();
  }

  // ─── Swarm apps (spike) ───────────────────────────────────────────────────
  // `/api/apps/*`. Validation failures come back as 400 with
  // `{ error, issues?: [{path, message}] }` — surfaced verbatim (see
  // `AppApiError`) so the app runtime can show the server's own wording.

  private async appRequest<T>(
    path: string,
    init: RequestInit | undefined,
    label: string,
  ): Promise<T> {
    const res = await fetch(`${this.getBaseUrl()}${path}`, {
      ...init,
      headers: this.getHeaders(),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as {
        error?: string;
        issues?: { path?: string; message?: string }[];
      } | null;
      const issues = body?.issues?.length
        ? ` (${body.issues.map((i) => `${i.path ?? ""}: ${i.message ?? ""}`).join("; ")})`
        : "";
      // Message shape is unchanged (every existing caller renders it as-is);
      // the structured `issues` ride along for surfaces that can place a
      // validation message on the field it belongs to.
      throw new AppApiError(`${label}: ${body?.error ?? res.status}${issues}`, res.status, [
        ...(body?.issues ?? []),
      ]);
    }
    return res.json() as Promise<T>;
  }

  async listApps(): Promise<{ apps: AppListItem[] }> {
    return this.appRequest("/api/apps", undefined, "Failed to list apps");
  }

  async inspectPageRoom(
    pageId: string,
    name: string,
  ): Promise<{
    schemaVersion: number;
    generation: string;
    state: unknown;
  } | null> {
    const namespace = encodeURIComponent(`task:page:${pageId}`);
    const key = `_room/${name}`;
    const params = new URLSearchParams({ prefix: key, limit: "1" });
    const response = await fetch(`${this.getBaseUrl()}/api/kv/_/${namespace}?${params}`, {
      headers: this.getHeaders(),
    });
    if (!response.ok) throw new Error(`Cannot read the saved room: ${response.status}`);
    const result = (await response.json()) as { entries: { key: string; value: unknown }[] };
    const entry = result.entries.find((candidate) => candidate.key === key);
    if (!entry) return null;
    const decoded = await fetch(`${this.getBaseUrl()}/api/rooms/decode`, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify({ value: entry.value }),
    });
    if (!decoded.ok) throw new Error(`Cannot decode the saved room: ${decoded.status}`);
    return decoded.json();
  }

  async getApp(id: string): Promise<{ app: AppDetail }> {
    return this.appRequest(`/api/apps/${encodeURIComponent(id)}`, undefined, "Failed to load app");
  }

  /**
   * RFC 7396 merge patch of an app (`app.manage`). `definition` merges into the
   * stored definition; a `null` value removes that key. `definition.icon` is
   * replaced whole, so switching icon types leaves no stale keys.
   */
  async patchApp(
    id: string,
    patch: {
      name?: string;
      description?: string | null;
      definition?: Record<string, unknown> & { icon?: AppIcon | null };
    },
  ): Promise<{ app: AppDetail }> {
    return this.appRequest(
      `/api/apps/${encodeURIComponent(id)}`,
      { method: "PATCH", body: JSON.stringify(patch) },
      "Failed to update app",
    );
  }

  /**
   * Resolve a named query from the app definition. `params` feed the query's
   * `{ "$param": "<name>" }` filters and ride as repeatable `param.<name>=`
   * keys (same idiom as the row-list `filter.<col>=`).
   */
  async runAppQuery(
    appId: string,
    queryName: string,
    params?: Record<string, string | number | boolean>,
  ): Promise<{ rows: AppRow[] }> {
    const search = new URLSearchParams();
    for (const [name, value] of Object.entries(params ?? {})) {
      search.set(`param.${name}`, String(value));
    }
    const query = search.toString();
    return this.appRequest(
      `/api/apps/${encodeURIComponent(appId)}/queries/${encodeURIComponent(queryName)}${
        query ? `?${query}` : ""
      }`,
      undefined,
      `Failed to run query ${queryName}`,
    );
  }

  async createAppRow(
    appId: string,
    model: string,
    values: Record<string, unknown>,
  ): Promise<{ row: AppRow }> {
    return this.appRequest(
      `/api/apps/${encodeURIComponent(appId)}/models/${encodeURIComponent(model)}/rows`,
      { method: "POST", body: JSON.stringify({ values }) },
      `Failed to create ${model}`,
    );
  }

  async updateAppRow(
    appId: string,
    model: string,
    rowId: string,
    values: Record<string, unknown>,
  ): Promise<{ row: AppRow }> {
    return this.appRequest(
      `/api/apps/${encodeURIComponent(appId)}/models/${encodeURIComponent(
        model,
      )}/rows/${encodeURIComponent(rowId)}`,
      { method: "PATCH", body: JSON.stringify({ values }) },
      `Failed to update ${model}`,
    );
  }

  /**
   * Invoke a named custom action from the app definition's `actions` map.
   * Script actions answer inline (`ok`/`result`/`stdout`); task actions answer
   * with the created `taskId`, whose status the caller then polls via
   * `fetchTask`.
   */
  async invokeAppAction(
    appId: string,
    name: string,
    input?: Record<string, unknown>,
    parentTaskId?: string,
    /**
     * Task-kind actions only. `followUp: false` skips the Lead follow-up
     * (review) of the created task; `requestedByUserId` names the picked
     * identity, which the server honors only for a shared operator key.
     * `session` puts the task in a SessionThread session.
     */
    options: {
      followUp?: boolean;
      requestedByUserId?: string;
      /** A SessionThread session: the server keys the task by app, key and requester. */
      session?: { key: string; scope?: "user" | "shared" };
    } = {},
  ): Promise<AppActionResponse> {
    return this.appRequest(
      `/api/apps/${encodeURIComponent(appId)}/actions/${encodeURIComponent(name)}`,
      {
        method: "POST",
        body: JSON.stringify({
          input: input ?? {},
          ...(parentTaskId ? { parentTaskId } : {}),
          ...(options.followUp === undefined ? {} : { followUp: options.followUp }),
          ...(options.requestedByUserId ? { requestedByUserId: options.requestedByUserId } : {}),
          ...(options.session ? { session: options.session } : {}),
        }),
      },
      `Failed to run action ${name}`,
    );
  }

  /**
   * This viewer's preferences for one app, already merged against the current
   * schema server-side. An app declaring no `userConfig` answers
   * `{ values: {}, schema: {} }` rather than 404.
   */
  async getAppUserConfig(appId: string): Promise<AppUserConfigResponse> {
    return this.appRequest(
      `/api/apps/${encodeURIComponent(appId)}/user-config`,
      undefined,
      "Failed to load app settings",
    );
  }

  /**
   * Replace this viewer's stored preferences wholesale — a field left OUT of
   * `values` is unset, and reads back as its declared default (or null).
   * Invalid values answer 400 with per-field `issues` (see `AppApiError`).
   */
  async putAppUserConfig(
    appId: string,
    values: Record<string, AppUserConfigValue>,
  ): Promise<AppUserConfigResponse> {
    return this.appRequest(
      `/api/apps/${encodeURIComponent(appId)}/user-config`,
      { method: "PUT", body: JSON.stringify({ values }) },
      "Failed to save app settings",
    );
  }

  async deleteAppRow(appId: string, model: string, rowId: string): Promise<{ ok: boolean }> {
    return this.appRequest(
      `/api/apps/${encodeURIComponent(appId)}/models/${encodeURIComponent(
        model,
      )}/rows/${encodeURIComponent(rowId)}`,
      { method: "DELETE" },
      `Failed to delete ${model}`,
    );
  }
}

export interface ExecutorTypeInfo {
  type: string;
  mode: "instant" | "async";
  configSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
}

export const api = new ApiClient();

function savingsParams(
  target: Record<string, string>,
  opts: { days?: 7 | 30 | 90; tier?: SavingsTier; components?: boolean },
): URLSearchParams {
  const params = new URLSearchParams(target);
  if (opts.days) params.set("days", String(opts.days));
  if (opts.tier) params.set("tier", opts.tier);
  if (opts.components) params.set("components", "true");
  return params;
}
