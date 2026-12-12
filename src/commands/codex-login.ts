/**
 * `agent-swarm codex-login` — authenticate Codex via ChatGPT OAuth.
 *
 * Runs the OAuth PKCE flow (browser redirect to localhost:1455, manual paste
 * fallback), extracts chatgpt_account_id from the JWT, and stores the
 * credentials in the swarm API config store at global scope.
 *
 * This is a non-UI command (plain stdout, no Ink) — it exits immediately
 * after completing or failing the OAuth flow.
 */

import { exec } from "node:child_process";
import { emitKeypressEvents } from "node:readline";

import { deriveCodexKeySuffix } from "../providers/codex-oauth/auth-json.js";
import { extractChatgptUserId, loginCodexOAuth } from "../providers/codex-oauth/flow.js";
import {
  loadAllCodexOAuthSlots,
  MAX_CODEX_OAUTH_SLOT,
  storeCodexOAuth,
} from "../providers/codex-oauth/storage.js";
import { getApiKey } from "../utils/api-key";
import { swarmApiFetch } from "../utils/swarm-api-fetch";

type PromptTextFn = (label: string, defaultValue: string) => Promise<string>;
type PromptSecretFn = (label: string, defaultValue: string, helpText?: string) => Promise<string>;

type ResolveCodexLoginConfigDeps = {
  env?: Record<string, string | undefined>;
  isInteractive?: boolean;
  promptText?: PromptTextFn;
  promptSecret?: PromptSecretFn;
};

type RunCodexLoginDeps = {
  resolveConfig?: typeof resolveCodexLoginConfig;
  login?: typeof loginCodexOAuth;
  store?: typeof storeCodexOAuth;
  loadAllSlots?: typeof loadAllCodexOAuthSlots;
  clearAuthBench?: typeof clearCodexAuthBench;
  readAuthFence?: typeof readCodexAuthFailureFence;
  log?: (message: string) => void;
  error?: (message: string) => void;
  exit?: (code: number) => void;
};

/**
 * Read the API's `authFailureFence` for the Codex pool. `runCodexLogin` reads it
 * BEFORE it stores the fresh credentials, so the clear below lifts only failures
 * recorded before that write.
 */
export async function readCodexAuthFailureFence(apiUrl: string, apiKey: string): Promise<number> {
  const resp = await swarmApiFetch(
    apiUrl,
    `${apiUrl}/api/keys/available?keyType=CODEX_OAUTH&totalKeys=1`,
    {
      headers: { Authorization: `Bearer ${apiKey}` },
    },
  );
  if (!resp.ok) throw new Error(`keys/available returned ${resp.status}`);
  const data = (await resp.json()) as { authFailureFence?: number };
  if (typeof data.authFailureFence !== "number") throw new Error("no authFailureFence in response");
  return data.authFailureFence;
}

/**
 * Lift an auth-failure bench on the re-logged key. A fresh login is proof of
 * health, so it passes `clearAuthBench: true` (the API also deletes the
 * `codex-auth-watch` bench marker). `authFence` binds the clear to the credential
 * write: failures recorded after the fresh login survive a late clear. It also
 * passes the slot, so the API retires a different login that the slot held
 * before. Returns `true` when a bench was lifted.
 */
export async function clearCodexAuthBench(
  apiUrl: string,
  apiKey: string,
  keySuffix: string,
  slot: number,
  authFence: number,
): Promise<boolean> {
  const resp = await swarmApiFetch(apiUrl, `${apiUrl}/api/keys/clear-rate-limit`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      keyType: "CODEX_OAUTH",
      keySuffix,
      clearAuthBench: true,
      keyIndex: slot,
      authFence,
    }),
  });
  if (!resp.ok) throw new Error(`clear-rate-limit returned ${resp.status}`);
  const data = (await resp.json()) as { cleared?: boolean };
  return data.cleared === true;
}

type ParsedCodexLoginArgs = {
  apiUrl?: string;
  apiKey?: string;
  slot?: number;
  showHelp: boolean;
};

function parseCodexLoginArgs(args: string[]): ParsedCodexLoginArgs {
  const parsed: ParsedCodexLoginArgs = { showHelp: false };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--api-url" && args[i + 1]) {
      parsed.apiUrl = args[++i]!;
    } else if (arg === "--api-key" && args[i + 1]) {
      parsed.apiKey = args[++i]!;
    } else if (arg === "--slot" && args[i + 1]) {
      parsed.slot = Number(args[++i]);
    } else if (arg === "--help" || arg === "-h") {
      parsed.showHelp = true;
    }
  }

  return parsed;
}

async function promptTextInput(label: string, defaultValue: string): Promise<string> {
  const { createInterface } = await import("node:readline");
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise<string>((resolve) => {
    const suffix = defaultValue ? ` [${defaultValue}]` : "";
    rl.question(`${label}${suffix}: `, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

export async function promptHiddenInput(
  label: string,
  _defaultValue: string,
  helpText?: string,
): Promise<string> {
  const stdin = process.stdin;
  const stdout = process.stdout;

  if (!stdin.isTTY || !stdout.isTTY || typeof stdin.setRawMode !== "function") {
    return promptTextInput(label, "");
  }

  if (helpText) {
    stdout.write(`${helpText}\n`);
  }
  stdout.write(`${label}: `);

  emitKeypressEvents(stdin);
  const wasRaw = stdin.isRaw;
  stdin.setRawMode(true);
  stdin.resume();

  return new Promise<string>((resolve, reject) => {
    let value = "";

    const cleanup = () => {
      stdin.setRawMode(Boolean(wasRaw));
      stdin.pause();
      stdin.removeListener("keypress", onKeypress);
      stdout.write("\n");
    };

    const onKeypress = (str: string, key: { name?: string; ctrl?: boolean; meta?: boolean }) => {
      if (key.ctrl && key.name === "c") {
        cleanup();
        reject(new Error("Aborted"));
        return;
      }

      if (key.name === "return" || key.name === "enter") {
        cleanup();
        resolve(value.trim());
        return;
      }

      if (key.name === "backspace") {
        if (value.length > 0) {
          value = value.slice(0, -1);
          stdout.write("\b \b");
        }
        return;
      }

      if (!key.ctrl && !key.meta && str) {
        value += str;
        stdout.write("*");
      }
    };

    stdin.on("keypress", onKeypress);
  });
}

export async function resolveCodexLoginConfig(
  args: string[],
  deps: ResolveCodexLoginConfigDeps = {},
): Promise<{ apiUrl: string; apiKey: string; slot?: number }> {
  const env = deps.env ?? process.env;
  const parsed = parseCodexLoginArgs(args);
  const promptText = deps.promptText ?? promptTextInput;
  const promptSecret = deps.promptSecret ?? promptHiddenInput;
  const isInteractive = deps.isInteractive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const defaultApiUrl = env.MCP_BASE_URL || "http://localhost:3013";
  const envApiKey = getApiKey(env);
  const defaultApiKey = envApiKey || "123123";

  let apiUrl = parsed.apiUrl ?? defaultApiUrl;
  let apiKey = parsed.apiKey ?? defaultApiKey;

  if (!parsed.apiUrl && isInteractive) {
    apiUrl = (await promptText("Swarm API URL", defaultApiUrl)).trim() || defaultApiUrl;
  }

  if (!parsed.apiKey && isInteractive) {
    const apiKeyHelp = envApiKey
      ? "Press Enter to use AGENT_SWARM_API_KEY/API_KEY from the environment"
      : "Press Enter to use the default local API key";
    apiKey =
      (await promptSecret("Swarm API key", defaultApiKey, apiKeyHelp)).trim() || defaultApiKey;
  }

  return { apiUrl, apiKey, slot: parsed.slot };
}

function printHelp() {
  console.log(`
agent-swarm codex-login — Authenticate Codex via ChatGPT OAuth

Usage:
  agent-swarm codex-login [options]

Options:
  --api-url <url>    Swarm API URL (default: MCP_BASE_URL or http://localhost:3013)
  --api-key <key>    Swarm API key (default: API_KEY or 123123)
  --slot <n>         Credential pool slot (0-100, default: next free slot)
  -h, --help         Show this help

Without flags, the command prompts interactively for the target API URL and
for the swarm API key using masked input when the terminal supports it.

This command runs the OpenAI Codex OAuth PKCE flow:
  1. Opens a browser to ChatGPT login
  2. Receives the authorization code via localhost:1455 callback
  3. Exchanges the code for access/refresh tokens
  4. Stores credentials in the swarm API config store

Deployed Codex workers automatically restore these credentials at boot.
`);
}

export async function runCodexLogin(args: string[], deps: RunCodexLoginDeps = {}): Promise<void> {
  const resolveConfig = deps.resolveConfig ?? resolveCodexLoginConfig;
  const login = deps.login ?? loginCodexOAuth;
  const store = deps.store ?? storeCodexOAuth;
  const loadAllSlots = deps.loadAllSlots ?? loadAllCodexOAuthSlots;
  const clearAuthBench = deps.clearAuthBench ?? clearCodexAuthBench;
  const readAuthFence = deps.readAuthFence ?? readCodexAuthFailureFence;
  const log = deps.log ?? console.log;
  const error = deps.error ?? console.error;
  const exit = deps.exit ?? ((code: number) => process.exit(code));

  if (parseCodexLoginArgs(args).showHelp) {
    printHelp();
    return;
  }

  let browserOpened = false;

  try {
    const { apiUrl, apiKey, slot: parsedSlot } = await resolveConfig(args);

    // Resolve target slot: explicit --slot N, or auto-pick next free.
    let slot: number;
    if (parsedSlot !== undefined) {
      if (!Number.isInteger(parsedSlot) || parsedSlot < 0 || parsedSlot > MAX_CODEX_OAUTH_SLOT) {
        error(`\nError: --slot must be an integer between 0 and ${MAX_CODEX_OAUTH_SLOT}`);
        exit(1);
        return;
      }
      slot = parsedSlot;
    } else {
      // A failed lookup must abort: an empty pool here would pick an occupied slot
      // and overwrite its credentials.
      const occupied = new Set(
        (await loadAllSlots(apiUrl, apiKey, { throwOnError: true })).map((s) => s.slot),
      );
      let next = 0;
      while (occupied.has(next) && next <= MAX_CODEX_OAUTH_SLOT) next++;
      if (next > MAX_CODEX_OAUTH_SLOT) {
        error(`\nError: All credential slots (0-${MAX_CODEX_OAUTH_SLOT}) are already in use`);
        exit(1);
        return;
      }
      slot = next;
    }

    log("Starting Codex ChatGPT OAuth login...\n");
    log(`Target swarm API: ${apiUrl}\n`);
    log(`Credential slot: ${slot}\n`);

    const creds = await login({
      onAuth: ({ url, instructions }) => {
        log(`Open this URL in your browser:\n\n  ${url}\n`);
        if (instructions) {
          log(instructions);
        }
        // Try to open the browser (fire-and-forget, non-fatal)
        if (!browserOpened) {
          browserOpened = true;
          const cmd =
            process.platform === "darwin"
              ? "open"
              : process.platform === "win32"
                ? "start"
                : "xdg-open";
          exec(`${cmd} "${url}"`, (err) => {
            if (err) {
              log("(Could not open browser automatically)\n");
            }
          });
        }
      },
      onPrompt: async ({ message }) => {
        return promptTextInput(message, "");
      },
      onProgress: (message) => {
        log(message);
      },
      onManualCodeInput: async () => {
        return promptTextInput("Or paste the authorization code here", "");
      },
    });

    log("\nOAuth flow completed successfully!");
    log(`  Account ID: ${creds.accountId}`);
    log(`  Expires: ${new Date(creds.expires).toISOString()}`);

    const userId = extractChatgptUserId(creds.access);
    if (userId) {
      try {
        // Re-read after OAuth: the pool can change while the browser login is open.
        const duplicateSlots = (await loadAllSlots(apiUrl, apiKey, { throwOnError: true }))
          .filter(
            (existing) =>
              existing.slot !== slot &&
              existing.creds.accountId === creds.accountId &&
              extractChatgptUserId(existing.creds.access) === userId,
          )
          .map((existing) => existing.slot);
        if (duplicateSlots.length > 0) {
          error(
            `Warning: This ChatGPT user already has Codex credentials in slot(s) ${duplicateSlots.join(", ")}. ` +
              `This login will also be stored in slot ${slot}. ` +
              `To replace existing credentials, re-run agent-swarm codex-login --slot ${duplicateSlots[0]}.`,
          );
        }
      } catch {
        error("Warning: Could not check existing Codex slots for duplicate accounts.");
      }
    }

    // Read the auth-failure fence before the credential write (see clearCodexAuthBench).
    const authFence = await readAuthFence(apiUrl, apiKey).catch((err: unknown) => err);

    // Store credentials in the swarm API config store
    log("\nStoring credentials in swarm API config store...");
    await store(apiUrl, apiKey, creds, slot);
    log(`Credentials stored successfully in slot ${slot}!`);

    // A re-login returns an auth-benched slot to the pool right away.
    // Non-fatal: the credentials are stored; a later re-login also lifts it.
    const keySuffix = deriveCodexKeySuffix(creds.access, creds.accountId, slot);
    try {
      if (typeof authFence !== "number") throw authFence;
      if (await clearAuthBench(apiUrl, apiKey, keySuffix, slot, authFence)) {
        log(`Lifted the auth-failure bench on key ...${keySuffix}.`);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      error(`Warning: could not lift the auth-failure bench on key ...${keySuffix}: ${message}`);
    }

    log("\nDeployed Codex workers will automatically restore these credentials at boot.");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    error(`\nError: ${message}`);
    exit(1);
  }
}
