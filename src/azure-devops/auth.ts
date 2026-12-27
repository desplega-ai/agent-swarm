import { isEnvFlagEnabled } from "../utils/env-flag";
import { verifyTokenEquality } from "../workflows/triggers";

/**
 * Azure DevOps Authentication & Webhook Verification
 *
 * Service hooks authenticate with HTTP Basic auth: the subscription's
 * "Basic authentication password" must equal AZURE_DEVOPS_WEBHOOK_SECRET
 * (the username is ignored). API calls use a Personal Access Token
 * (AZURE_DEVOPS_TOKEN) as the Basic auth password.
 */

let initialized = false;
let webhookSecret: string | null = null;
let apiToken: string | null = null;
let orgUrl: string | null = null;

export function isAzureDevOpsEnabled(): boolean {
  return (
    !!process.env.AZURE_DEVOPS_WEBHOOK_SECRET && !isEnvFlagEnabled("AZURE_DEVOPS_DISABLE", false)
  );
}

export function initAzureDevOps(): void {
  if (initialized) return;
  if (!isAzureDevOpsEnabled()) {
    console.log("[AzureDevOps] Integration disabled (AZURE_DEVOPS_WEBHOOK_SECRET not set)");
    return;
  }

  webhookSecret = process.env.AZURE_DEVOPS_WEBHOOK_SECRET!;
  apiToken = process.env.AZURE_DEVOPS_TOKEN ?? null;
  orgUrl = normalizeOrgUrl(process.env.AZURE_DEVOPS_ORG_URL);
  initialized = true;

  console.log(`[AzureDevOps] Integration initialized (org: ${orgUrl ?? "from payload"})`);
}

/**
 * Verify an Azure DevOps service-hook request from its `Authorization` header.
 * Only the Basic auth password is compared, in constant time.
 */
export function verifyAzureDevOpsWebhook(authorizationHeader: string | undefined): boolean {
  if (!webhookSecret) return false;
  if (!authorizationHeader?.startsWith("Basic ")) return false;
  const decoded = Buffer.from(authorizationHeader.slice("Basic ".length), "base64").toString();
  const separator = decoded.indexOf(":");
  if (separator === -1) return false;
  const password = decoded.slice(separator + 1);
  return verifyTokenEquality(webhookSecret, password);
}

/** Get the Azure DevOps PAT for API calls. */
export function getAzureDevOpsToken(): string | null {
  return apiToken;
}

/** Get the configured organization URL without a trailing slash, if any. */
export function getAzureDevOpsOrgUrl(): string | null {
  return orgUrl;
}

export function normalizeOrgUrl(url: string | null | undefined): string | null {
  const trimmed = url?.trim().replace(/\/+$/, "");
  return trimmed ? trimmed : null;
}

/**
 * Organization identity of an Azure DevOps URL: `dev.azure.com/{org}` or the
 * `{org}.visualstudio.com` host, lowercased. Null for anything that is not a
 * plain HTTPS URL, so credentials are never attached to it.
 */
export function orgKeyOf(url: string | null | undefined): string | null {
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) return null;
  const host = parsed.host.toLowerCase();
  if (host !== "dev.azure.com") return host;
  const org = parsed.pathname.split("/").find(Boolean);
  return org ? `${host}/${org.toLowerCase()}` : null;
}

/**
 * Whether the PAT may be sent to `url`. With a configured organization only
 * that organization qualifies; without one, only the public Azure DevOps hosts.
 */
export function isTrustedOrgUrl(url: string | null | undefined): boolean {
  const key = orgKeyOf(url);
  if (!key) return false;
  const configured = orgKeyOf(orgUrl);
  if (orgUrl) return key === configured;
  return key.startsWith("dev.azure.com/") || key.endsWith(".visualstudio.com");
}

/**
 * Bot name for plain-text `@name` mentions. Read on every call: a stored
 * swarm_config value reaches process.env after this module loads, and again
 * on each config reload.
 */
export function getAzureDevOpsBotName(): string {
  return process.env.AZURE_DEVOPS_BOT_NAME || "agent-swarm-bot";
}

/** Reset state for testing and config reloads. */
export function resetAzureDevOps(): void {
  initialized = false;
  webhookSecret = null;
  apiToken = null;
  orgUrl = null;
}
