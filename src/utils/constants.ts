/**
 * Shared constants used across worker- and server-side code.
 */

import { isEnvFlagEnabled, parseEnvFlag } from "./env-flag";
import { isDevOrTestNodeEnv } from "./node-env";

/** Maximum profile-file length in JavaScript characters (not UTF-8 bytes). */
export { MAX_PROFILE_FILE_LENGTH } from "@desplega/extensions/limits";

/**
 * Default dashboard URL used when neither `APP_URL` nor the deprecated
 * `DASHBOARD_URL` is set. Points at the public production dashboard so links
 * (Slack messages, approval URLs, page share links, post-OAuth redirects)
 * stay renderable even when an operator forgets to configure it. Local dev
 * should set `APP_URL` (e.g. in `.env`) to point at the local dashboard.
 */
export const DEFAULT_APP_URL = "https://app.agent-swarm.dev";

/**
 * Resolve every explicitly configured app/dashboard URL. Each env var may be
 * a comma-separated origin list; entries are returned in precedence order with
 * trailing slashes stripped.
 *
 * Precedence: `APP_URL` entries → `DASHBOARD_URL` entries (deprecated alias,
 * kept for back-compat).
 */
export function getConfiguredAppUrls(): string[] {
  return [process.env.APP_URL, process.env.DASHBOARD_URL]
    .flatMap((value) => (value ?? "").split(","))
    .map((value) => value.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}

/**
 * Resolve the effective app/dashboard URL — the public origin the user's
 * browser is sent to (post-login redirects, Slack/approval links, page
 * `app_url` share links). Trailing slashes are stripped.
 *
 * Precedence: first configured `APP_URL` entry → first configured
 * `DASHBOARD_URL` entry (deprecated alias, kept for back-compat) → fallback.
 * This is the single source of truth; call sites must not re-read
 * `APP_URL`/`DASHBOARD_URL` directly.
 */
export function getAppUrl(fallback = DEFAULT_APP_URL): string {
  return (getConfiguredAppUrls()[0] || fallback).replace(/\/+$/, "");
}

/**
 * Local dashboard origins (Vite ports and portless `*.localhost`) that may
 * iframe pages without being listed in `APP_URL`. Returned only when NODE_ENV
 * is explicitly development or test: deployed images leave NODE_ENV unset, and
 * an unset value must not let a localhost origin frame production pages.
 */
export function getLocalDevAppOrigins(): string[] {
  if (!isDevOrTestNodeEnv()) return [];
  return [
    "http://localhost:5274",
    "http://localhost:5175",
    "http://127.0.0.1:5274",
    "http://127.0.0.1:5175",
    "https://*.localhost",
    "http://*.localhost",
  ];
}

/**
 * Internal API/MCP base URL — how workers/agents and in-process callers reach
 * the API server. May be a private/cluster address (e.g. the Helm ClusterIP
 * `http://<release>-api:3013`). Do NOT use for browser-facing or
 * externally-registered URLs (OAuth redirect URIs, webhook URLs): those must
 * resolve to a host the browser / third party can reach — use
 * {@link getPublicMcpBaseUrl} (no request context) or `deriveApiBaseUrl(req)`
 * (request-scoped) instead. Trailing slashes are stripped.
 */
export function getMcpBaseUrl(): string {
  const raw = process.env.MCP_BASE_URL?.trim();
  return (raw || `http://localhost:${process.env.PORT || "3013"}`).replace(/\/+$/, "");
}

let apiLoopbackBaseUrl: string | undefined;

/** API process only: record this server's loopback URL once it listens. */
export function setApiLoopbackBaseUrl(url: string): void {
  apiLoopbackBaseUrl = url.replace(/\/+$/, "");
}

/**
 * Base URL that scripts, the script tools, script workflow subprocesses and any
 * other API-side code use to call this API with its own key. Order: the
 * `SCRIPT_API_BASE_URL` deployment env, then this server's loopback URL once it
 * listens, then {@link getMcpBaseUrl}. Loopback keeps these calls off the public
 * proxy that `MCP_BASE_URL` often names, and off a stored `MCP_BASE_URL` row.
 * Never use it for URLs that leave this host.
 */
export function getScriptApiBaseUrl(): string {
  const override = process.env.SCRIPT_API_BASE_URL?.trim();
  if (override) return override.replace(/\/+$/, "");
  return apiLoopbackBaseUrl ?? getMcpBaseUrl();
}

/**
 * Public, browser-/externally-reachable origin of the API server — where
 * `/api/mcp-oauth/callback`, OAuth redirect URIs, and registered webhook URLs
 * resolve. Falls back to {@link getMcpBaseUrl} when the public and internal
 * hosts are the same (local dev, single-box, or an ngrok/tunnel set as
 * `MCP_BASE_URL`). In split deployments (Helm), set `PUBLIC_MCP_BASE_URL` to
 * the public ingress URL while `MCP_BASE_URL` stays the internal service
 * address. Trailing slashes are stripped.
 */
export function getPublicMcpBaseUrl(): string {
  const raw = process.env.PUBLIC_MCP_BASE_URL?.trim();
  return raw ? raw.replace(/\/+$/, "") : getMcpBaseUrl();
}

/**
 * Default agent-fs live host used when `AGENT_FS_LIVE_URL` is unset. Points at
 * the public production live server so any link rendered in Slack/UI is
 * always reachable. Self-hosted operators should set `AGENT_FS_LIVE_URL`.
 */
export const DEFAULT_AGENT_FS_LIVE_URL = "https://live.agent-fs.dev";

/**
 * Resolve the effective agent-fs live URL from `AGENT_FS_LIVE_URL` (with
 * trailing slashes stripped), falling back to {@link DEFAULT_AGENT_FS_LIVE_URL}.
 */
export function getAgentFsLiveUrl(): string {
  const raw = process.env.AGENT_FS_LIVE_URL?.trim();
  return (raw || DEFAULT_AGENT_FS_LIVE_URL).replace(/\/+$/, "");
}

/** Where people-facing agent-fs file links point: Comb in the dashboard, or the live app. */
export type AgentFsLinkTarget = "dashboard" | "live";

/**
 * Where people-facing file links point. An explicit `AGENT_FS_LINK_TARGET`
 * (trimmed, lowercased) wins. Unset, blank, or invalid: `dashboard` when an
 * `APP_URL` / `DASHBOARD_URL` is configured (not the hosted fallback) and
 * Comb is not explicitly off (`COMB_ENABLED=false`), else `live`.
 */
function readAgentFsLinkTarget(): AgentFsLinkTarget {
  const raw = process.env.AGENT_FS_LINK_TARGET?.trim().toLowerCase();
  if (raw === "dashboard" || raw === "live") return raw;
  return getConfiguredAppUrls().length > 0 && !isCombExplicitlyOff() ? "dashboard" : "live";
}

/**
 * The base URL (no trailing slash) that a people-facing file link starts with,
 * per {@link readAgentFsLinkTarget}. `dashboard` uses `APP_URL` when one is
 * configured and Comb is on, else the live app.
 *
 * The prompt surface checks only an explicit `COMB_ENABLED=false`: a worker
 * sees `COMB_ENABLED` only from a swarm_config row (RELOADABLE_ENV_KEYS in
 * runner.ts) and may lack the API's agent-fs settings, so `isCombEnabled()`
 * does not hold there.
 */
export function resolveAgentFsLinkBase(surface: "prompt" | "attachment"): string {
  if (readAgentFsLinkTarget() === "dashboard" && getConfiguredAppUrls().length > 0) {
    if (surface === "prompt" ? !isCombExplicitlyOff() : isCombEnabled()) return getAppUrl();
  }
  return getAgentFsLiveUrl();
}

/**
 * The query string for a file link that starts with `base`. A live-app link
 * gets `?apiUrl=<AGENT_FS_PUBLIC_URL>` when that URL is set, so a browser with
 * no agent-fs key knows which agent-fs to sign in to (the agent-fs invite link
 * convention). Empty for a dashboard link or with no public agent-fs URL.
 */
export function agentFsFileLinkQuery(base: string): string {
  if (base !== getAgentFsLiveUrl()) return "";
  const publicUrl = process.env.AGENT_FS_PUBLIC_URL?.trim().replace(/\/+$/, "");
  return publicUrl ? `?apiUrl=${encodeURIComponent(publicUrl)}` : "";
}

/**
 * Optional fallback agent-fs `org_id` for attachments that store only `path`.
 * Strictly opt-in — when neither env var is set, the renderer keeps the
 * `agent-fs:<path>` raw-string fallback. Row-level IDs always win over the
 * env-var defaults so per-attachment overrides remain authoritative.
 */
export function getAgentFsDefaultOrgId(): string | undefined {
  const raw = process.env.AGENT_FS_DEFAULT_ORG_ID?.trim();
  return raw || undefined;
}

/**
 * Optional fallback agent-fs `drive_id`. See {@link getAgentFsDefaultOrgId}.
 */
export function getAgentFsDefaultDriveId(): string | undefined {
  const raw = process.env.AGENT_FS_DEFAULT_DRIVE_ID?.trim();
  return raw || undefined;
}

/** An agent-fs file for a link: its path plus an optional org/drive pair. */
export interface AgentFsFileRef {
  path?: string | null;
  orgId?: string | null;
  driveId?: string | null;
}

/** A "." or ".." path segment, raw or encoded (`%2e`). */
const DOT_SEGMENT_RE = /^(?:\.|%2e){1,2}$/i;

/**
 * `<orgId>/<driveId>/<encoded-path>` for an agent-fs file link, when we have
 * enough info: `path` plus a matched `orgId`/`driveId` pair. When a row
 * supplies neither ID, the pair may come from env-var defaults. A partial row
 * never mixes its ID with a default. A "." or ".." segment returns null: the
 * browser would resolve it to a path outside the drive.
 */
export function agentFsFileRoute(opts: AgentFsFileRef): string | null {
  const path = opts.path?.trim();
  if (!path) return null;
  const rowOrgId = opts.orgId?.trim();
  const rowDriveId = opts.driveId?.trim();
  const hasRowId = Boolean(rowOrgId || rowDriveId);
  const orgId = hasRowId ? rowOrgId : getAgentFsDefaultOrgId();
  const driveId = hasRowId ? rowDriveId : getAgentFsDefaultDriveId();
  if (!orgId || !driveId) return null;
  const segments = path.replace(/^\/+/, "").split("/");
  if (segments.some((segment) => DOT_SEGMENT_RE.test(segment))) return null;
  // Never double-encode an already-encoded segment: preserve existing %HH
  // escapes byte-for-byte, including in segments that also contain raw text.
  const encodedPath = segments
    .map((segment) => encodeURIComponent(segment).replace(/%25([0-9a-f]{2})/gi, "%$1"))
    .join("/");
  return `${orgId}/${driveId}/${encodedPath}`;
}

/**
 * Resolve a public agent-fs live URL for an attachment (see
 * {@link agentFsFileRoute} for the id, dot-segment, and encoding rules). Null
 * when that route is null; callers fall back to the raw `agent-fs:<path>`
 * display instead.
 *
 * Shape:  ${liveHost}/file/~/<orgId>/<driveId>/<normalized-path>[?apiUrl=<AGENT_FS_PUBLIC_URL>]
 */
export function buildAgentFsLiveUrl(opts: AgentFsFileRef): string | null {
  const route = agentFsFileRoute(opts);
  const live = getAgentFsLiveUrl();
  return route ? `${live}/file/~/${route}${agentFsFileLinkQuery(live)}` : null;
}

/**
 * A people-facing link to an agent-fs file, on the base from
 * {@link resolveAgentFsLinkBase} (`attachment`): Comb in the dashboard when
 * `APP_URL` is set and Comb is on, else the live app. Null like
 * {@link buildAgentFsLiveUrl}.
 */
export function buildAgentFsFileLink(opts: AgentFsFileRef): string | null {
  const route = agentFsFileRoute(opts);
  const base = resolveAgentFsLinkBase("attachment");
  return route ? `${base}/file/~/${route}${agentFsFileLinkQuery(base)}` : null;
}

export interface CombState {
  enabled: boolean;
  /** An explicit `COMB_ENABLED` decided it; otherwise the unset default did. */
  explicit: boolean;
  /** What is missing, for `/status` `agent_fs.comb.reason`. Null when Comb is on. */
  reason: string | null;
}

/**
 * Comb (the agent-fs review space in the dashboard). It always needs
 * `AGENT_FS_API_URL`, and an explicit `COMB_ENABLED=false` turns it off. An
 * explicit `COMB_ENABLED=true` turns it on. Unset, it is on only when the
 * browser has an agent-fs address: `AGENT_FS_PUBLIC_URL`, or the API's
 * `/agentfs` proxy (`AGENT_FS_PROXY`, on by default with `AGENT_FS_API_URL`).
 * Reads `process.env` per call, so a config reload applies without a restart.
 */
export function getCombState(): CombState {
  const apiUrl = process.env.AGENT_FS_API_URL?.trim().replace(/\/+$/, "");
  const explicit = isCombFlagExplicit();
  if (isCombExplicitlyOff()) {
    return { enabled: false, explicit, reason: "COMB_ENABLED is false." };
  }
  if (!apiUrl) return { enabled: false, explicit, reason: "AGENT_FS_API_URL is not set." };
  if (!explicit && !process.env.AGENT_FS_PUBLIC_URL?.trim() && !isAgentFsProxyEnabled()) {
    return {
      enabled: false,
      explicit,
      reason:
        "AGENT_FS_PROXY is false and AGENT_FS_PUBLIC_URL is not set, so a browser has no agent-fs address.",
    };
  }
  return { enabled: true, explicit, reason: null };
}

/** `COMB_ENABLED` holds a recognized flag literal (the two parses agree only then). */
function isCombFlagExplicit(): boolean {
  const raw = process.env.COMB_ENABLED;
  return parseEnvFlag(raw, true) === parseEnvFlag(raw, false);
}

/** `COMB_ENABLED` is an explicit false. Also readable on a worker, unlike {@link isCombEnabled}. */
export function isCombExplicitlyOff(): boolean {
  return isCombFlagExplicit() && !isEnvFlagEnabled("COMB_ENABLED", false);
}

/**
 * Comb is on: see {@link getCombState}. `getCombConfig()` (`src/comb/config.ts`)
 * reports it.
 */
export function isCombEnabled(): boolean {
  return getCombState().enabled;
}

/**
 * `AGENT_FS_PROXY`: the API serves agent-fs at `/agentfs/*` (plus the public
 * `/share/*` and `/site/*` pages), and Comb uses `<public API URL>/agentfs`.
 * Read per request, so a config upsert applies without a restart.
 * Defaults on when `AGENT_FS_API_URL` is nonblank. An explicit flag wins.
 */
export function isAgentFsProxyEnabled(): boolean {
  return isEnvFlagEnabled("AGENT_FS_PROXY", Boolean(process.env.AGENT_FS_API_URL?.trim()));
}
