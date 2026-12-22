/**
 * File materialization, parsing, suffix derivation and secret redaction for
 * Antigravity CLI's file-based OAuth token storage.
 *
 * When `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` is set (or in container/SSH
 * environments without a system keyring), `agy` reads and writes its stored
 * OAuth credentials at `<HOME>/.gemini/antigravity-cli/antigravity-oauth-token`.
 */

import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { registerVolatileSecret, scrubSecrets } from "../../utils/secret-scrubber.js";
import type { AntigravityOAuthCredentials } from "./types.js";

/** Relative path under `$HOME` where `agy` stores file-backed OAuth tokens. */
export const ANTIGRAVITY_TOKEN_RELATIVE_PATH = join(
  ".gemini",
  "antigravity-cli",
  "antigravity-oauth-token",
);

export function antigravityTokenFilePath(home: string, unified = false): string {
  const path = join(home, ANTIGRAVITY_TOKEN_RELATIVE_PATH);
  return unified ? `${path}-unified` : path;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function parseGcpSettings(raw: unknown): AntigravityOAuthCredentials["gcp"] {
  if (!isRecord(raw)) return undefined;
  const project = nonEmptyString(raw.project);
  const location = nonEmptyString(raw.location);
  return project || location
    ? { ...(project ? { project } : {}), ...(location ? { location } : {}) }
    : undefined;
}

/**
 * Parse and normalize an Antigravity OAuth credentials payload.
 *
 * Accepts either:
 * 1. Native `agy` `StoredToken` JSON (`{ token: { access_token, refresh_token, token_type, expiry }, auth_method, id_token_email }`), or
 * 2. Flat OAuth JSON (`{ access_token, refresh_token, token_type?, expiry?, email? }`).
 */
export function parseAntigravityCredentials(raw: unknown): AntigravityOAuthCredentials | null {
  if (typeof raw === "string") {
    try {
      return parseAntigravityCredentials(JSON.parse(raw));
    } catch {
      return null;
    }
  }
  if (!isRecord(raw)) return null;

  const authMethodRaw = nonEmptyString(raw.auth_method);
  const authMethod =
    authMethodRaw === "gcp" || authMethodRaw === "enterprise" ? authMethodRaw : "consumer";
  const unified = raw.unified === true || authMethod === "gcp";

  const tokenObj = isRecord(raw.token) ? raw.token : raw;
  const accessToken = nonEmptyString(tokenObj.access_token);
  const refreshToken = nonEmptyString(tokenObj.refresh_token);
  if (!accessToken && !refreshToken) return null;

  const tokenType = nonEmptyString(tokenObj.token_type) ?? "Bearer";
  const expiryRaw = nonEmptyString(tokenObj.expiry);
  const expiresNum =
    typeof tokenObj.expires === "number" && Number.isFinite(tokenObj.expires)
      ? tokenObj.expires
      : undefined;
  const expiry =
    expiryRaw ??
    (expiresNum !== undefined
      ? new Date(expiresNum).toISOString()
      : new Date(Date.now() + 3600_000).toISOString());

  const email = nonEmptyString(raw.id_token_email) ?? nonEmptyString(raw.email);
  const userTier = nonEmptyString(raw.user_tier);
  const projectId = nonEmptyString(raw.project_id);
  const location = nonEmptyString(raw.location);
  const region = nonEmptyString(raw.region);
  const gcp = parseGcpSettings(raw.gcp);

  return {
    token: {
      access_token: accessToken ?? "",
      token_type: tokenType,
      refresh_token: refreshToken ?? "",
      expiry,
    },
    auth_method: authMethod,
    ...(unified ? { unified: true } : {}),
    ...(region ? { region } : {}),
    ...(gcp ? { gcp } : {}),
    ...(email ? { id_token_email: email } : {}),
    ...(userTier ? { user_tier: userTier } : {}),
    ...(projectId ? { project_id: projectId } : {}),
    ...(location ? { location } : {}),
  };
}

/**
 * Derive a stable, non-secret 5-character suffix for pool tracking and UI display.
 * Mirrors `deriveCodexKeySuffix`: never exposes raw token material.
 */
export function deriveAntigravityKeySuffix(
  creds: Pick<AntigravityOAuthCredentials, "id_token_email" | "token">,
  slot: number,
): string {
  const seed =
    creds.id_token_email?.trim().toLowerCase() ||
    creds.token.refresh_token ||
    creds.token.access_token ||
    `slot-${slot}`;
  const digest = createHash("sha256").update(`antigravity:${slot}:${seed}`).digest("base64url");
  return digest.slice(0, 5);
}

/**
 * Redact Antigravity OAuth tokens in raw, URI-encoded and JSON-escaped forms,
 * then pass through `scrubSecrets`.
 */
export function redactAntigravityTokens(
  text: string,
  tokens: readonly (string | undefined)[],
): string {
  let out = text;
  for (const token of tokens) {
    if (!token) continue;
    const forms = new Set([token, encodeURIComponent(token), JSON.stringify(token).slice(1, -1)]);
    for (const form of forms) {
      out = out.split(form).join("[REDACTED:antigravity_oauth_token]");
    }
  }
  return scrubSecrets(out);
}

/** Register access/refresh tokens with the volatile secret scrubber. */
export function registerAntigravityCredentialSecrets(creds: AntigravityOAuthCredentials): void {
  if (creds.token.access_token) {
    registerVolatileSecret(creds.token.access_token, "antigravity-access-token");
  }
  if (creds.token.refresh_token) {
    registerVolatileSecret(creds.token.refresh_token, "antigravity-refresh-token");
  }
}

/**
 * Atomically write `<home>/.gemini/antigravity-cli/antigravity-oauth-token`
 * with owner-only `0o600` permissions so `agy` picks it up under
 * `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`.
 */
export async function materializeAntigravityTokenFile(
  home: string,
  creds: AntigravityOAuthCredentials,
): Promise<string> {
  const { gcp: _gcp, ...token } = creds;
  const target = antigravityTokenFilePath(home, creds.unified);
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.swarm-${process.pid}-${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify(token, null, 2)}\n`, { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, target);
    // The CLI uses this marker to select the unified profile.
    if (creds.unified) {
      await writeFile(`${antigravityTokenFilePath(home)}-unified-session`, "1", { mode: 0o600 });
    }
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
  return target;
}

/** Prefer unified credentials when both CLI files are present. */
export async function readAntigravityTokenFile(
  home: string,
): Promise<AntigravityOAuthCredentials | null> {
  try {
    const unifiedPath = antigravityTokenFilePath(home, true);
    const unified = Bun.file(unifiedPath);
    if (await unified.exists()) {
      const raw: unknown = await unified.json();
      if (!isRecord(raw)) return null;
      const creds = parseAntigravityCredentials({ ...raw, unified: true });
      if (!creds || creds.auth_method !== "gcp") return creds;

      const settings = Bun.file(join(dirname(unifiedPath), "settings.json"));
      if (!(await settings.exists())) return creds;
      const rawSettings: unknown = await settings.json();
      const gcp = isRecord(rawSettings) ? parseGcpSettings(rawSettings.gcp) : undefined;
      return gcp ? { ...creds, gcp } : creds;
    }
    const legacy = Bun.file(antigravityTokenFilePath(home));
    return (await legacy.exists()) ? parseAntigravityCredentials(await legacy.text()) : null;
  } catch {
    return null;
  }
}
