/**
 * Antigravity Google OAuth flows (CLI-backed and
 * direct Google OAuth2 PKCE HTTP flow).
 *
 * Security invariants:
 * - Zero hardcoded Google OAuth client secrets in source code.
 * - Spawns the official `agy` binary inside an isolated
 *   temp `$HOME` with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`, so `agy` performs
 *   the OAuth exchange with its own built-in client and writes
 *   a legacy or unified token file.
 * - When `ANTIGRAVITY_OAUTH_CLIENT_SECRET` (or a loopback
 *   `ANTIGRAVITY_OAUTH_BASE_URL` for tests / Vercel `emulate`) is configured,
 *   supports a direct HTTP PKCE exchange with no `agy` binary required on the
 *   API server.
 */

import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
  detachedProcessGroup,
  registerProcessGroup,
  terminateProcessGroup,
} from "../../utils/process-group.js";
import { scrubSecrets } from "../../utils/secret-scrubber.js";
import { decodeJwt } from "../codex-oauth/flow.js";
import { generatePKCE } from "../codex-oauth/pkce.js";
import { readAntigravityTokenFile, redactAntigravityTokens } from "./token-file.js";
import type { AntigravityOAuthCredentials } from "./types.js";

export const ANTIGRAVITY_DEFAULT_CLIENT_ID =
  "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
export const ANTIGRAVITY_OAUTH_REDIRECT_URI = "https://antigravity.google/oauth-callback";
export const ANTIGRAVITY_OAUTH_SCOPES = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/experimentsandconfigs",
  "https://www.googleapis.com/auth/aicode",
  "openid",
] as const;

const DEFAULT_GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/auth";
const DEFAULT_GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const DEFAULT_GOOGLE_USERINFO_URL = "https://www.googleapis.com/oauth2/v2/userinfo";
const UPSTREAM_TIMEOUT_MS = 15_000;
const AUTH_URL_STARTUP_TIMEOUT_MS = 15_000;
const CLI_COMPLETE_TIMEOUT_MS = 30_000;

/**
 * Env vars safe to pass from the API server or CLI host to `agy` sign-in.
 * Never inherit the full parent `process.env` so API secrets (DB URLs,
 * encryption keys, webhook secrets, OAuth client secrets) stay isolated.
 */
const AGY_LOGIN_ALLOWED_ENV_KEYS = new Set([
  "PATH",
  "LANG",
  "TERM",
  "TMPDIR",
  "TEMP",
  "TMP",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "XDG_RUNTIME_DIR",
  "DISPLAY",
  "BROWSER",
]);

/**
 * `ANTIGRAVITY_OAUTH_BASE_URL` is an env-only loopback test override (for
 * unit tests and Vercel `emulate`). Non-loopback origins are ignored so
 * Google credentials can never be redirected to an arbitrary host.
 */
export function resolveAntigravityOAuthBaseUrl(raw: string | undefined): string | null {
  const configured = raw?.trim();
  if (!configured) return null;
  try {
    const url = new URL(configured);
    const loopback =
      url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
    if (url.protocol === "http:" && loopback) return url.origin;
  } catch {
    // fall through
  }
  console.warn(
    "[antigravity-oauth] ANTIGRAVITY_OAUTH_BASE_URL must be a loopback http origin; ignored",
  );
  return null;
}

/** Locate the `agy` executable (`AGY_BINARY` / `ANTIGRAVITY_BINARY` override, else `PATH`). */
export function resolveAgyBinary(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const override = env.AGY_BINARY?.trim() || env.ANTIGRAVITY_BINARY?.trim();
  if (override) return override;
  return Bun.which("agy", { PATH: env.PATH }) || null;
}

/**
 * Parse a user-pasted authorization input: either a full redirect URL
 * (`https://antigravity.google/oauth-callback?code=...&state=...` or
 * `http://127.0.0.1:<port>/...?code=...`), a query string (`code=...`), or a
 * bare authorization code.
 */
export function parseAntigravityAuthorizationInput(input: string): {
  code?: string;
  state?: string;
} {
  const value = input.trim();
  if (!value) return {};

  try {
    const url = new URL(value);
    const code = url.searchParams.get("code") ?? undefined;
    const state = url.searchParams.get("state") ?? undefined;
    if (code) return { code, state };
  } catch {
    // not a URL
  }

  if (value.includes("code=")) {
    const query = value.startsWith("?") ? value.slice(1) : value;
    const params = new URLSearchParams(query);
    const code = params.get("code") ?? undefined;
    const state = params.get("state") ?? undefined;
    if (code) return { code, state };
  }

  return { code: value };
}

/** Extract the Google OAuth authorization URL printed by `agy`. */
export function extractAntigravityAuthUrl(text: string): string | null {
  const match = text.match(/https:\/\/accounts\.google\.com\/o\/oauth2\/(?:v2\/)?auth\?[^\s"'<>]+/);
  if (match) return match[0].replace(/[).,;]+$/, "");
  const loopbackMatch = text.match(/http:\/\/(?:127\.0\.0\.1|localhost):\d+\/[^\s"'<>]+/);
  return loopbackMatch ? loopbackMatch[0].replace(/[).,;]+$/, "") : null;
}

/** True only when the OAuth authorization URL redirects to a local loopback callback. */
export function isLoopbackOAuthRedirect(authorizationUrl: string): boolean {
  try {
    const parsed = new URL(authorizationUrl);
    const redirect = parsed.searchParams.get("redirect_uri");
    if (!redirect) return false;
    const target = new URL(redirect);
    return (
      target.protocol === "http:" &&
      (target.hostname === "127.0.0.1" ||
        target.hostname === "localhost" ||
        target.hostname === "[::1]")
    );
  } catch {
    return false;
  }
}

export interface DirectGoogleOAuthFlow {
  url: string;
  state: string;
  verifier: string;
  redirectUri: string;
  clientId: string;
  clientSecret: string;
  tokenUrl: string;
  userInfoUrl: string;
}

/**
 * Create a direct PKCE Google OAuth flow when `ANTIGRAVITY_OAUTH_CLIENT_SECRET`
 * or a loopback `ANTIGRAVITY_OAUTH_BASE_URL` is configured.
 */
export async function createDirectGoogleOAuthFlow(
  env: Record<string, string | undefined> = process.env,
): Promise<DirectGoogleOAuthFlow | null> {
  const loopbackBase = resolveAntigravityOAuthBaseUrl(env.ANTIGRAVITY_OAUTH_BASE_URL);
  const clientId = env.ANTIGRAVITY_OAUTH_CLIENT_ID?.trim() || ANTIGRAVITY_DEFAULT_CLIENT_ID;
  const clientSecret =
    env.ANTIGRAVITY_OAUTH_CLIENT_SECRET?.trim() || (loopbackBase ? "emulate-test-secret" : "");
  if (!clientSecret) return null;

  const { verifier, challenge } = await generatePKCE();
  const state = randomBytes(16).toString("base64url");
  const authBase = loopbackBase ? `${loopbackBase}/o/oauth2/v2/auth` : DEFAULT_GOOGLE_AUTH_URL;
  const tokenUrl = loopbackBase ? `${loopbackBase}/oauth2/token` : DEFAULT_GOOGLE_TOKEN_URL;
  const userInfoUrl = loopbackBase
    ? `${loopbackBase}/oauth2/v2/userinfo`
    : DEFAULT_GOOGLE_USERINFO_URL;
  const redirectUri = env.ANTIGRAVITY_OAUTH_REDIRECT_URI?.trim() || ANTIGRAVITY_OAUTH_REDIRECT_URI;

  const url = new URL(authBase);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", ANTIGRAVITY_OAUTH_SCOPES.join(" "));
  url.searchParams.set("state", state);

  return {
    url: url.toString(),
    state,
    verifier,
    redirectUri,
    clientId,
    clientSecret,
    tokenUrl,
    userInfoUrl,
  };
}

/** Exchange an authorization code + PKCE verifier via Google's OAuth2 token endpoint. */
export async function exchangeDirectGoogleAuthCode(params: {
  code: string;
  verifier: string;
  redirectUri: string;
  clientId: string;
  clientSecret: string;
  tokenUrl?: string;
  userInfoUrl?: string;
  signal?: AbortSignal;
}): Promise<AntigravityOAuthCredentials> {
  const tokenUrl = params.tokenUrl ?? DEFAULT_GOOGLE_TOKEN_URL;
  const timeoutSignal = AbortSignal.timeout(UPSTREAM_TIMEOUT_MS);
  const signal = params.signal ? AbortSignal.any([timeoutSignal, params.signal]) : timeoutSignal;
  const response = await fetch(tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: params.clientId,
      client_secret: params.clientSecret,
      code: params.code,
      code_verifier: params.verifier,
      redirect_uri: params.redirectUri,
    }),
    signal,
  });

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(
      `Google token exchange failed (HTTP ${response.status}): ${redactAntigravityTokens(text.slice(0, 300), [params.code, params.clientSecret])}`,
    );
  }

  const json = (await response.json()) as Record<string, unknown>;
  const accessToken = typeof json.access_token === "string" ? json.access_token : "";
  const refreshToken = typeof json.refresh_token === "string" ? json.refresh_token : "";
  const expiresIn = typeof json.expires_in === "number" ? json.expires_in : 3600;
  const tokenType = typeof json.token_type === "string" ? json.token_type : "Bearer";

  if (!accessToken) {
    throw new Error("Google token response did not include an access_token");
  }

  let email: string | undefined;
  if (typeof json.id_token === "string") {
    const claims = decodeJwt(json.id_token);
    if (typeof claims?.email === "string" && claims.email.trim()) {
      email = claims.email.trim();
    }
  }

  if (!email && params.userInfoUrl) {
    try {
      const uiRes = await fetch(params.userInfoUrl, {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(5_000),
      });
      if (uiRes.ok) {
        const ui = (await uiRes.json()) as Record<string, unknown>;
        if (typeof ui.email === "string" && ui.email.trim()) {
          email = ui.email.trim();
        }
      }
    } catch {
      // Non-fatal: email is display metadata only.
    }
  }

  return {
    token: {
      access_token: accessToken,
      token_type: tokenType,
      refresh_token: refreshToken,
      expiry: new Date(Date.now() + expiresIn * 1000).toISOString(),
    },
    auth_method: "consumer",
    ...(email ? { id_token_email: email } : {}),
  };
}

const AGY_OUTPUT_LIMIT = 16_384;
const AT_SIGN = String.raw`(?:@|%(?:25)*40|\\u0040)`;
const HAS_AT_SIGN = new RegExp(AT_SIGN, "i");
const STARTS_WITH_AT_SIGN = new RegExp(`^${AT_SIGN}`, "i");
const ENDS_WITH_AT_SIGN = new RegExp(`${AT_SIGN}$`, "i");

/**
 * Remove account emails from `agy` output, also when the output wraps them.
 *
 * A wrapped address looks the same as an address next to another word. So this
 * does not match the address itself: words that only a line break separates
 * count as one word, and a word with an at sign goes away as a whole. That can
 * hide a harmless word at a line edge, but never leaves a part of the address.
 */
function redactAccountEmails(output: string): string {
  const text = stripVTControlCharacters(output)
    // Invisible characters. The line breaks and tabs stay.
    .replace(/\uFEFF|(?![\s\u0085])[\p{Cc}\p{Cf}]/gu, "")
    // Box borders around a wrapped line.
    .replace(/[\u2500-\u257F]/g, " ")
    .replace(/\s*[\r\n\v\f\u0085\u2028\u2029][\s\u0085]*/g, "\n")
    .trim()
    .replace(/Select\s+a\s+plan\s+for\s[^:]*:?/gi, "Select a plan for [REDACTED:account]: ");
  const words = text.split(/[^\S\n]+/);
  // A full buffer can start in the middle of an address.
  if (output.length >= AGY_OUTPUT_LIMIT) words[0] = "";
  const joined = words.map((word) => word.replaceAll("\n", ""));
  return words
    .map((word, i) =>
      HAS_AT_SIGN.test(joined[i] ?? "") ||
      ENDS_WITH_AT_SIGN.test(joined[i - 1] ?? "") ||
      STARTS_WITH_AT_SIGN.test(joined[i + 1] ?? "")
        ? "[REDACTED:account]"
        : word,
    )
    .join(" ")
    .trim();
}

/** The end of the `agy` output for an error text, without secrets or account names. */
function cliErrorSnippet(captured: { stdout: string; stderr: string }): string {
  // Redact each stream alone: the other stream can write in the middle of an address.
  const text = [captured.stdout, captured.stderr]
    .map(redactAccountEmails)
    .filter(Boolean)
    .join("\n");
  return scrubSecrets(text).slice(-400);
}

export interface AgyCliOAuthSession {
  readonly authorizationUrl: string;
  /** True when the CLI waits for a pasted authorization code or redirect URL on stdin. */
  readonly requiresCodePaste?: boolean;
  /** Submit a pasted authorization code or redirect URL to complete login. */
  complete(codeOrUrl: string): Promise<AntigravityOAuthCredentials>;
  /** Wait for local browser callback completion (when started with `remote: false`). */
  waitForCompletion(timeoutMs?: number): Promise<AntigravityOAuthCredentials>;
  /** Submit the code, or the plan number after a plan prompt. */
  advance(input: string | number): Promise<AntigravityOAuthCredentials | { plans: string[] }>;
  /** Cancel the running `agy` process and delete the temp HOME. */
  cancel(): Promise<void>;
}

/**
 * Spawn `agy` sign-in inside an isolated temp `$HOME` with
 * `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`, capture the printed Google OAuth URL,
 * and return a handle to complete or cancel the login.
 */
export async function startAgyCliOAuthSession(
  opts: {
    binary?: string;
    remote?: boolean;
    unified?: boolean;
    env?: Record<string, string | undefined>;
    startupTimeoutMs?: number;
  } = {},
): Promise<AgyCliOAuthSession> {
  const baseEnv = opts.env ?? process.env;
  const binary = opts.binary ?? resolveAgyBinary(baseEnv);
  if (!binary) {
    throw new Error(
      "Antigravity CLI (`agy`) was not found on PATH. Install it from https://antigravity.google/docs/getting-started or set AGY_BINARY.",
    );
  }

  const tempHome = await mkdtemp(join(tmpdir(), "swarm-agy-oauth-"));
  const remote = opts.remote ?? true;
  const spawnEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (AGY_LOGIN_ALLOWED_ENV_KEYS.has(k) || k.startsWith("LC_")) {
      spawnEnv[k] = v;
    }
  }
  spawnEnv.HOME = tempHome;
  spawnEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1";
  spawnEnv.AGY_CLI_DISABLE_AUTO_UPDATE = "1";
  if (remote) {
    spawnEnv.SSH_CONNECTION = baseEnv.SSH_CONNECTION || "agent-swarm 1 2 3";
  }

  const args = opts.unified ? ["login", "--no-browser"] : ["acp", "--login"];
  const proc = registerProcessGroup(
    Bun.spawn([binary, ...args], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: spawnEnv,
      detached: detachedProcessGroup,
    }),
  );

  let cleanupPromise: Promise<void> | undefined;
  const captured = { stdout: "", stderr: "" };
  let resolvePlans: ((plans: string[]) => void) | undefined;
  const planPrompt = new Promise<string[]>((resolve) => {
    resolvePlans = resolve;
  });
  let resolveUrl: ((url: string) => void) | null = null;
  let rejectUrl: ((err: Error) => void) | null = null;

  const urlPromise = new Promise<string>((resolve, reject) => {
    resolveUrl = resolve;
    rejectUrl = reject;
  });

  const cleanup = () => {
    cleanupPromise ??= (async () => {
      try {
        await terminateProcessGroup(proc.pid);
      } catch {
        try {
          proc.kill("SIGKILL");
        } catch {
          // already exited
        }
      }
      await rm(tempHome, { recursive: true, force: true }).catch(() => {});
    })();
    return cleanupPromise;
  };

  const tryExtractUrl = (text: string) => {
    if (!resolveUrl) return;
    const found = extractAntigravityAuthUrl(text);
    if (found) {
      const cb = resolveUrl;
      resolveUrl = null;
      rejectUrl = null;
      cb(found);
    }
  };

  const tryExtractPlans = (output: string) => {
    if (!opts.unified || !resolvePlans) return;
    const menu = output.match(
      /(?:^|\n)Select a plan for [^\n]+:\r?\n([\s\S]*?)Enter plan number \(1-(\d+), or q to cancel\):/,
    );
    if (!menu?.[1]) return;
    const plans = [...menu[1].matchAll(/^\s*(\d+)\. ([^\r\n]+)\r?$/gm)];
    if (
      plans.length !== Number(menu[2]) ||
      plans.some((plan, index) => Number(plan[1]) !== index + 1)
    )
      return;
    resolvePlans(plans.map((plan) => redactAccountEmails(plan[2] ?? "")));
    resolvePlans = undefined;
  };

  const readStream = async (name: "stdout" | "stderr") => {
    const stream = proc[name];
    if (!stream) return;
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let lineBuffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true });
        captured[name] = (captured[name] + text).slice(-AGY_OUTPUT_LIMIT);
        tryExtractPlans(captured[name]);
        lineBuffer += text;
        let idx = lineBuffer.indexOf("\n");
        while (idx !== -1) {
          const line = lineBuffer.slice(0, idx);
          lineBuffer = lineBuffer.slice(idx + 1);
          tryExtractUrl(line);
          idx = lineBuffer.indexOf("\n");
        }
      }
      const tail = decoder.decode();
      if (tail) {
        captured[name] += tail;
        lineBuffer += tail;
      }
      if (lineBuffer.trim()) {
        tryExtractUrl(lineBuffer);
      }
    } catch {
      // stream closed
    }
  };

  const stdoutDone = readStream("stdout");
  const stderrDone = readStream("stderr");

  const exitPromise = proc.exited.then(async (code) => {
    await Promise.allSettled([stdoutDone, stderrDone]);
    if (rejectUrl) {
      const cb = rejectUrl;
      resolveUrl = null;
      rejectUrl = null;
      const snippet = cliErrorSnippet(captured);
      cb(
        new Error(`Antigravity login exited early (code ${code})${snippet ? `: ${snippet}` : ""}`),
      );
    }
    return code;
  });

  const startupTimeoutMs = opts.startupTimeoutMs ?? AUTH_URL_STARTUP_TIMEOUT_MS;
  let authorizationUrl: string;
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    authorizationUrl = await Promise.race([
      urlPromise,
      new Promise<never>((_, reject) => {
        startupTimer = setTimeout(
          () => reject(new Error("Timed out waiting for Antigravity sign-in URL.")),
          startupTimeoutMs,
        );
      }),
    ]);
  } catch (err) {
    await cleanup();
    throw err;
  } finally {
    if (startupTimer) clearTimeout(startupTimer);
  }

  const finishAndReadToken = async (timeoutMs: number): Promise<AntigravityOAuthCredentials> => {
    let finishTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const code = await Promise.race([
        exitPromise,
        new Promise<never>((_, reject) => {
          finishTimer = setTimeout(
            () => reject(new Error("Timed out waiting for Antigravity login to finish.")),
            timeoutMs,
          );
        }),
      ]);
      if (code !== 0) {
        const snippet = cliErrorSnippet(captured);
        throw new Error(`Antigravity login failed (exit ${code})${snippet ? `: ${snippet}` : ""}`);
      }
      const creds = await readAntigravityTokenFile(tempHome);
      if (!creds) {
        throw new Error("Antigravity login exited cleanly, but no OAuth token file was written.");
      }
      return creds;
    } finally {
      if (finishTimer) clearTimeout(finishTimer);
      await cleanup();
    }
  };

  const sendLine = async (value: string) => {
    const trimmed = value.trim();
    if (!trimmed || /[\r\n]/.test(trimmed)) {
      throw new Error("Enter one authorization code, callback URL, or plan number.");
    }
    proc.stdin.write(`${trimmed}\n`);
    await proc.stdin.flush();
  };

  return {
    authorizationUrl,
    requiresCodePaste: remote || !isLoopbackOAuthRedirect(authorizationUrl),
    async complete(codeOrUrl: string): Promise<AntigravityOAuthCredentials> {
      try {
        await sendLine(codeOrUrl);
        proc.stdin.end();
        return await finishAndReadToken(CLI_COMPLETE_TIMEOUT_MS);
      } catch (err) {
        await cleanup();
        throw err;
      }
    },
    async advance(input) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await sendLine(String(input));
        if (typeof input === "number") return await finishAndReadToken(CLI_COMPLETE_TIMEOUT_MS);
        const next = await Promise.race([
          exitPromise,
          planPrompt,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("Timed out waiting for Antigravity sign-in.")),
              CLI_COMPLETE_TIMEOUT_MS,
            );
          }),
        ]);
        return Array.isArray(next)
          ? { plans: next }
          : await finishAndReadToken(CLI_COMPLETE_TIMEOUT_MS);
      } catch (error) {
        await cleanup();
        throw error;
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
    async waitForCompletion(timeoutMs = 300_000): Promise<AntigravityOAuthCredentials> {
      return finishAndReadToken(timeoutMs);
    },
    cancel: cleanup,
  };
}
