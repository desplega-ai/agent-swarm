/**
 * `agent-swarm grok-login` — authenticate a SuperGrok subscription via the
 * official Grok CLI's device-code flow and store the session in the swarm
 * config store as `grok_oauth_<slot>`.
 *
 * xAI's OAuth client id and endpoints are undocumented, so this wraps
 * `grok login --device-auth` in a temporary `GROK_HOME` (inherited stdio,
 * device code rendered by the CLI's own TTY prompt) and reads the resulting
 * `$GROK_HOME/auth.json` instead of reimplementing the flow. The temp dir is
 * always removed.
 *
 * This is a non-UI command (plain stdout, no Ink).
 */

import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type GrokAuthJson, readGrokAuthJson } from "../providers/grok-oauth/auth-json";
import {
  allocateAndStoreGrokOAuth,
  loadAllGrokOAuthSlots,
  MAX_GROK_OAUTH_SLOT,
  storeGrokOAuth,
} from "../providers/grok-oauth/storage";
import { getApiKey } from "../utils/api-key";
import { promptHiddenInput } from "./codex-login";

type PromptTextFn = (label: string, defaultValue: string) => Promise<string>;
type PromptSecretFn = (label: string, defaultValue: string, helpText?: string) => Promise<string>;

type ResolveGrokLoginConfigDeps = {
  env?: Record<string, string | undefined>;
  isInteractive?: boolean;
  promptText?: PromptTextFn;
  promptSecret?: PromptSecretFn;
};

type RunGrokLoginDeps = {
  resolveConfig?: typeof resolveGrokLoginConfig;
  runLoginCommand?: (grokHome: string) => Promise<number>;
  readAuthJson?: (grokHome: string) => Promise<GrokAuthJson | null>;
  store?: typeof storeGrokOAuth;
  allocateAndStore?: typeof allocateAndStoreGrokOAuth;
  loadAllSlots?: typeof loadAllGrokOAuthSlots;
  log?: (message: string) => void;
  error?: (message: string) => void;
  exit?: (code: number) => void;
};

type ParsedGrokLoginArgs = {
  apiUrl?: string;
  apiKey?: string;
  slot?: number;
  showHelp: boolean;
};

export function parseGrokLoginArgs(args: string[]): ParsedGrokLoginArgs {
  const parsed: ParsedGrokLoginArgs = { showHelp: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--api-url" && args[i + 1]) parsed.apiUrl = args[++i]!;
    else if (arg === "--api-key" && args[i + 1]) parsed.apiKey = args[++i]!;
    else if (arg === "--slot" && args[i + 1]) parsed.slot = Number(args[++i]);
    else if (arg === "--help" || arg === "-h") parsed.showHelp = true;
  }
  return parsed;
}

async function promptTextInput(label: string, defaultValue: string): Promise<string> {
  const { createInterface } = await import("node:readline");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise<string>((resolve) => {
    const suffix = defaultValue ? ` [${defaultValue}]` : "";
    rl.question(`${label}${suffix}: `, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

export async function resolveGrokLoginConfig(
  args: string[],
  deps: ResolveGrokLoginConfigDeps = {},
): Promise<{ apiUrl: string; apiKey: string; slot?: number }> {
  const env = deps.env ?? process.env;
  const parsed = parseGrokLoginArgs(args);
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
    const help = envApiKey
      ? "Press Enter to use AGENT_SWARM_API_KEY/API_KEY from the environment"
      : "Press Enter to use the default local API key";
    apiKey = (await promptSecret("Swarm API key", defaultApiKey, help)).trim() || defaultApiKey;
  }

  return { apiUrl, apiKey, slot: parsed.slot };
}

function printHelp(log: (message: string) => void = console.log) {
  log(`
agent-swarm grok-login — Authenticate a SuperGrok subscription via the Grok CLI

Usage:
  agent-swarm grok-login [options]

Options:
  --api-url <url>    Swarm API URL (default: MCP_BASE_URL or http://localhost:3013)
  --api-key <key>    Swarm API key (default: API_KEY or 123123)
  --slot <n>         Credential pool slot (0-${MAX_GROK_OAUTH_SLOT}, default: next free slot)
  -h, --help         Show this help

Runs \`grok login --device-auth\` in a temporary GROK_HOME with inherited
stdio, then stores the resulting auth.json as a global grok_oauth_<slot>.
Deployed grok workers restore the pool at boot.
`);
}

/** Run the Grok CLI device login with an isolated GROK_HOME. */
export async function runGrokDeviceLogin(grokHome: string): Promise<number> {
  const binary = process.env.GROK_BINARY?.trim() || "grok";
  return new Promise<number>((resolve, reject) => {
    const child = spawn(binary, ["login", "--device-auth"], {
      stdio: "inherit",
      env: { ...process.env, GROK_HOME: grokHome },
    });
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

export async function runGrokLogin(args: string[], deps: RunGrokLoginDeps = {}): Promise<void> {
  const resolveConfig = deps.resolveConfig ?? resolveGrokLoginConfig;
  const runLoginCommand = deps.runLoginCommand ?? runGrokDeviceLogin;
  const readAuthJson = deps.readAuthJson ?? readGrokAuthJson;
  const store = deps.store ?? storeGrokOAuth;
  const loadAllSlots = deps.loadAllSlots ?? loadAllGrokOAuthSlots;
  const log = deps.log ?? console.log;
  const error = deps.error ?? console.error;
  const fail = (code: number) => {
    if (deps.exit) deps.exit(code);
    else process.exitCode = code;
  };

  if (parseGrokLoginArgs(args).showHelp) {
    printHelp(log);
    return;
  }

  const grokHome = await mkdtemp(join(tmpdir(), "swarm-grok-login-"));
  let exitCode: number | undefined;
  try {
    const { apiUrl, apiKey, slot: parsedSlot } = await resolveConfig(args);

    if (
      parsedSlot !== undefined &&
      (!Number.isInteger(parsedSlot) || parsedSlot < 0 || parsedSlot > MAX_GROK_OAUTH_SLOT)
    ) {
      error(`\nError: --slot must be an integer between 0 and ${MAX_GROK_OAUTH_SLOT}`);
      exitCode = 1;
      return;
    }

    log(`Target swarm API: ${apiUrl}`);
    log(`Credential slot: ${parsedSlot !== undefined ? parsedSlot : "auto (allocated on save)"}`);
    log("Starting SuperGrok device login (a URL and code will be printed)...\n");

    const code = await runLoginCommand(grokHome);
    if (code !== 0) {
      error(`\nError: grok login exited with code ${code}`);
      exitCode = 1;
      return;
    }

    const auth = await readAuthJson(grokHome);
    if (!auth) {
      error(`\nError: grok login completed but ${join(grokHome, "auth.json")} was not found`);
      exitCode = 1;
      return;
    }

    log("\nStoring credentials in swarm API config store...");
    let storedSlot: number;
    if (parsedSlot !== undefined) {
      await store(apiUrl, apiKey, auth, parsedSlot);
      storedSlot = parsedSlot;
    } else if (deps.allocateAndStore) {
      const allocated = await deps.allocateAndStore(apiUrl, apiKey, auth);
      storedSlot = allocated.slot;
    } else if (deps.store || deps.loadAllSlots) {
      const existing = await loadAllSlots(apiUrl, apiKey, { throwOnError: true });
      const occupied = new Set(existing.map((s) => s.slot));
      let next = 0;
      while (occupied.has(next) && next <= MAX_GROK_OAUTH_SLOT) next++;
      if (next > MAX_GROK_OAUTH_SLOT) {
        error(`\nError: All credential slots (0-${MAX_GROK_OAUTH_SLOT}) are already in use`);
        exitCode = 1;
        return;
      }
      await store(apiUrl, apiKey, auth, next);
      storedSlot = next;
    } else {
      const allocated = await allocateAndStoreGrokOAuth(apiUrl, apiKey, auth);
      storedSlot = allocated.slot;
    }
    log(`Credentials stored successfully in slot ${storedSlot}!`);
    log("\nDeployed grok workers will automatically restore these credentials at boot.");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    error(`\nError: ${message}`);
    exitCode = 1;
  } finally {
    await rm(grokHome, { recursive: true, force: true });
    if (exitCode !== undefined) {
      fail(exitCode);
    }
  }
}
