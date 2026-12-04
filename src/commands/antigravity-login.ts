/**
 * `agent-swarm antigravity-login` -- authenticate Google Antigravity via OAuth
 * and store the credentials in the swarm API config store (`antigravity_oauth_<n>`).
 *
 * Supports three flows:
 * 1. Local browser OAuth (default): spawns `agy acp --login` in an isolated temp
 *    HOME with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`, opens the browser (or prints
 *    the URL), and captures the resulting `antigravity-oauth-token`.
 * 2. Remote / OOB code paste (`--remote`): forces `https://antigravity.google/oauth-callback`
 *    so the operator can sign in on any device and paste the authorization code.
 * 3. Token file import (`--from-file [path]`): imports an existing
 *    `antigravity-oauth-token` JSON file (default `~/.gemini/antigravity-cli/antigravity-oauth-token`).
 */

import { homedir } from "node:os";
import { startAgyCliOAuthSession } from "../providers/antigravity-oauth/flow.js";
import {
  loadAllAntigravityOAuthSlots,
  MAX_ANTIGRAVITY_OAUTH_SLOT,
  storeAntigravityOAuth,
} from "../providers/antigravity-oauth/storage.js";
import {
  antigravityTokenFilePath,
  parseAntigravityCredentials,
} from "../providers/antigravity-oauth/token-file.js";
import type { AntigravityOAuthCredentials } from "../providers/antigravity-oauth/types.js";
import { getApiKey } from "../utils/api-key";
import { promptHiddenInput } from "./codex-login.js";

type PromptTextFn = (label: string, defaultValue: string) => Promise<string>;
type PromptSecretFn = (label: string, defaultValue: string, helpText?: string) => Promise<string>;

type ResolveAntigravityLoginConfigDeps = {
  env?: Record<string, string | undefined>;
  isInteractive?: boolean;
  promptText?: PromptTextFn;
  promptSecret?: PromptSecretFn;
};

type RunAntigravityLoginDeps = {
  resolveConfig?: typeof resolveAntigravityLoginConfig;
  startOAuthSession?: typeof startAgyCliOAuthSession;
  readTokenFile?: (path: string) => Promise<AntigravityOAuthCredentials | null>;
  promptCode?: () => Promise<string>;
  openUrl?: (url: string) => void;
  store?: typeof storeAntigravityOAuth;
  loadAllSlots?: typeof loadAllAntigravityOAuthSlots;
  log?: (message: string) => void;
  error?: (message: string) => void;
  exit?: (code: number) => void;
};

type ParsedAntigravityLoginArgs = {
  apiUrl?: string;
  apiKey?: string;
  slot?: number;
  remote: boolean;
  fromFile?: string;
  showHelp: boolean;
};

export function parseAntigravityLoginArgs(args: string[]): ParsedAntigravityLoginArgs {
  const parsed: ParsedAntigravityLoginArgs = { remote: false, showHelp: false };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "-h" || arg === "--help") {
      parsed.showHelp = true;
      continue;
    }
    if (arg === "--remote") {
      parsed.remote = true;
      continue;
    }
    if (arg === "--from-file") {
      const next = args[i + 1];
      if (next && !next.startsWith("-")) {
        parsed.fromFile = next;
        i += 1;
      } else {
        parsed.fromFile = antigravityTokenFilePath(homedir());
      }
      continue;
    }
    if (arg.startsWith("--from-file=")) {
      const val = arg.slice("--from-file=".length).trim();
      parsed.fromFile = val || antigravityTokenFilePath(homedir());
      continue;
    }
    if (arg === "--api-url") {
      const next = args[i + 1];
      if (!next || next.startsWith("-")) throw new Error("Missing value for --api-url");
      parsed.apiUrl = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--api-url=")) {
      const val = arg.slice("--api-url=".length).trim();
      if (!val) throw new Error("Missing value for --api-url");
      parsed.apiUrl = val;
      continue;
    }
    if (arg === "--api-key") {
      const next = args[i + 1];
      if (!next || next.startsWith("-")) throw new Error("Missing value for --api-key");
      parsed.apiKey = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--api-key=")) {
      const val = arg.slice("--api-key=".length).trim();
      if (!val) throw new Error("Missing value for --api-key");
      parsed.apiKey = val;
      continue;
    }
    if (arg === "--slot") {
      const next = args[i + 1];
      if (!next || next.startsWith("-")) throw new Error("Missing value for --slot");
      parsed.slot = parseSlotValue(next);
      i += 1;
      continue;
    }
    if (arg.startsWith("--slot=")) {
      parsed.slot = parseSlotValue(arg.slice("--slot=".length).trim());
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }

  return parsed;
}

function parseSlotValue(raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > MAX_ANTIGRAVITY_OAUTH_SLOT) {
    throw new Error(
      `Invalid --slot value "${raw}": must be an integer between 0 and ${MAX_ANTIGRAVITY_OAUTH_SLOT}`,
    );
  }
  return n;
}

async function promptTextLine(label: string, defaultValue: string): Promise<string> {
  process.stdout.write(`${label} [${defaultValue}]: `);
  const rl = await import("node:readline");
  const iface = rl.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await new Promise<string>((resolve) => iface.question("", resolve));
    return answer.trim() || defaultValue;
  } finally {
    iface.close();
  }
}

export async function resolveAntigravityLoginConfig(
  args: string[],
  deps: ResolveAntigravityLoginConfigDeps = {},
): Promise<{
  apiUrl: string;
  apiKey: string;
  slot?: number;
  remote: boolean;
  fromFile?: string;
  showHelp: boolean;
}> {
  const parsed = parseAntigravityLoginArgs(args);
  if (parsed.showHelp) {
    return {
      apiUrl: "",
      apiKey: "",
      remote: parsed.remote,
      fromFile: parsed.fromFile,
      showHelp: true,
    };
  }

  const env = deps.env ?? process.env;
  const isInteractive = deps.isInteractive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const promptText = deps.promptText ?? promptTextLine;
  const promptSecret = deps.promptSecret ?? promptHiddenInput;

  const defaultApiUrl = (env.MCP_BASE_URL || "http://localhost:3013").replace(/\/$/, "");
  const defaultApiKey = getApiKey(env);

  let apiUrl = parsed.apiUrl;
  let apiKey = parsed.apiKey;

  if (!apiUrl) {
    apiUrl = isInteractive ? await promptText("Swarm API URL", defaultApiUrl) : defaultApiUrl;
  }
  apiUrl = apiUrl.replace(/\/$/, "");

  if (!apiKey) {
    apiKey = isInteractive
      ? await promptSecret("Swarm API Key", defaultApiKey, "Press Enter for default")
      : defaultApiKey;
  }

  return {
    apiUrl,
    apiKey,
    slot: parsed.slot,
    remote: parsed.remote,
    fromFile: parsed.fromFile,
    showHelp: false,
  };
}

function openBrowser(url: string): void {
  const argv =
    process.platform === "darwin"
      ? ["open", url]
      : process.platform === "win32"
        ? ["cmd", "/c", "start", "", url]
        : ["xdg-open", url];
  try {
    Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  } catch {
    // Best-effort browser open; URL is always printed too.
  }
}

function printAntigravityLoginHelp(log: (msg: string) => void): void {
  log(
    `
agent-swarm antigravity-login - Authenticate Google Antigravity via OAuth

Usage:
  agent-swarm antigravity-login [options]

Options:
  --api-url <url>        Swarm API URL (default: MCP_BASE_URL or http://localhost:3013)
  --api-key <key>        Swarm API key (default: AGENT_SWARM_API_KEY or API_KEY)
  --slot <n>             Target pool slot (0-${MAX_ANTIGRAVITY_OAUTH_SLOT}; default: next free slot)
  --remote               Use remote OOB code paste instead of local browser callback
  --from-file [path]     Import an existing antigravity-oauth-token file instead of signing in
  -h, --help             Show this help
`.trim(),
  );
}

async function defaultReadTokenFile(path: string): Promise<AntigravityOAuthCredentials | null> {
  const file = Bun.file(path);
  if (!(await file.exists())) return null;
  try {
    return parseAntigravityCredentials(await file.text());
  } catch {
    return null;
  }
}

export async function runAntigravityLogin(
  args: string[] = [],
  deps: RunAntigravityLoginDeps = {},
): Promise<void> {
  const log = deps.log ?? ((msg: string) => console.log(msg));
  const logError = deps.error ?? ((msg: string) => console.error(msg));
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  const resolveConfig = deps.resolveConfig ?? resolveAntigravityLoginConfig;
  const startOAuthSession = deps.startOAuthSession ?? startAgyCliOAuthSession;
  const readTokenFile = deps.readTokenFile ?? defaultReadTokenFile;
  const openUrl = deps.openUrl ?? openBrowser;
  const store = deps.store ?? storeAntigravityOAuth;
  const loadAllSlots = deps.loadAllSlots ?? loadAllAntigravityOAuthSlots;

  let config: Awaited<ReturnType<typeof resolveAntigravityLoginConfig>>;
  try {
    config = await resolveConfig(args);
  } catch (err) {
    logError(`Error: ${err instanceof Error ? err.message : String(err)}`);
    exit(1);
    return;
  }

  if (config.showHelp) {
    printAntigravityLoginHelp(log);
    return;
  }

  log(`Authenticating Google Antigravity for swarm API at ${config.apiUrl}...`);

  let creds: AntigravityOAuthCredentials;
  try {
    if (config.fromFile) {
      const loaded = await readTokenFile(config.fromFile);
      if (!loaded) {
        throw new Error(
          `Could not read valid Antigravity OAuth credentials from ${config.fromFile}`,
        );
      }
      creds = loaded;
    } else {
      const session = await startOAuthSession({ remote: config.remote });
      try {
        log("\nOpen this link in your browser to sign in with Google:\n");
        log(`  ${session.authorizationUrl}\n`);
        if (!config.remote) {
          openUrl(session.authorizationUrl);
          log("Waiting for browser callback...");
          creds = await session.waitForCompletion();
        } else {
          const promptCode =
            deps.promptCode ??
            (async () => {
              const rl = await import("node:readline");
              const iface = rl.createInterface({ input: process.stdin, output: process.stdout });
              try {
                return await new Promise<string>((resolve) =>
                  iface.question("Paste the authorization code (or full callback URL): ", resolve),
                );
              } finally {
                iface.close();
              }
            });
          const code = await promptCode();
          creds = await session.complete(code);
        }
      } finally {
        await session.cancel();
      }
    }
  } catch (err) {
    logError(`Authentication failed: ${err instanceof Error ? err.message : String(err)}`);
    exit(1);
    return;
  }

  const existingSlots = await loadAllSlots(config.apiUrl, config.apiKey);
  let targetSlot = config.slot;
  if (targetSlot === undefined) {
    const usedSlots = new Set(existingSlots.map((s) => s.slot));
    let nextFree = 0;
    while (usedSlots.has(nextFree) && nextFree <= MAX_ANTIGRAVITY_OAUTH_SLOT) {
      nextFree += 1;
    }
    if (nextFree > MAX_ANTIGRAVITY_OAUTH_SLOT) {
      logError(`No Antigravity OAuth slots available (max ${MAX_ANTIGRAVITY_OAUTH_SLOT}).`);
      exit(1);
      return;
    }
    targetSlot = nextFree;
  }

  if (creds.id_token_email) {
    const duplicateSlots = existingSlots
      .filter(
        (s) =>
          s.slot !== targetSlot &&
          s.creds.id_token_email?.toLowerCase() === creds.id_token_email?.toLowerCase(),
      )
      .map((s) => s.slot);
    if (duplicateSlots.length > 0) {
      log(
        `Warning: ${creds.id_token_email} is already stored in slot(s) ${duplicateSlots.join(", ")}.`,
      );
      log(
        `To replace existing credentials, re-run agent-swarm antigravity-login --slot ${duplicateSlots[0]}.`,
      );
    }
  }

  try {
    await store(config.apiUrl, config.apiKey, creds, targetSlot);
  } catch (err) {
    logError(`Failed to store credentials: ${err instanceof Error ? err.message : String(err)}`);
    exit(1);
    return;
  }

  const who = creds.id_token_email ? ` (${creds.id_token_email})` : "";
  log(`\nStored Antigravity OAuth credentials${who} in slot ${targetSlot}.`);
  log("Workers with HARNESS_PROVIDER=antigravity will use these credentials on their next task.");
}
