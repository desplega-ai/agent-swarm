#!/usr/bin/env bun
import "./utils/internal-ai/register-bedrock.ts";

import { Spinner } from "@inkjs/ui";
import { Box, render, Text, useApp } from "ink";
import type { ComponentType } from "react";
import { createElement, useEffect, useState } from "react";
import pkg from "../package.json";
import { dbCopyHelp } from "./commands/db-copy-help.ts";
import { getApiKey, setApiKey } from "./utils/api-key.ts";
import { installConsoleScrub } from "./utils/console-scrub.ts";
import { scrubSecrets } from "./utils/secret-scrubber.ts";

// Get CLI name from bin field (assumes single key)
const binName = Object.keys(pkg.bin)[0];

// Restore cursor on exit — only when stdout is a TTY.  Non-TTY invocations
// (like the codex-session-runner subprocess whose stdout is a JSON pipe)
// must not inject terminal escape sequences into the byte stream.
const restoreCursor = () => {
  if (process.stdout.isTTY) process.stdout.write("\x1B[?25h");
};
process.on("exit", restoreCursor);
process.on("SIGINT", () => {
  restoreCursor();
  process.exit(0);
});

interface ParsedArgs {
  command: string | undefined;
  port: string;
  key: string;
  msg: string;
  headless: boolean;
  dryRun: boolean;
  restore: boolean;
  yes: boolean;
  systemPrompt: string;
  systemPromptFile: string;
  additionalArgs: string[];
  preset: string;
  maxConcurrentTasks: string | undefined;
  pullPolicy: string | undefined;
  containerEngine: string | undefined;
  noAgentFs: boolean;
  open: boolean;
  showHelp: boolean;
  dbPath: string;
}

function parseArgs(args: string[]): ParsedArgs {
  const command = args[0] && !args[0].startsWith("-") ? args[0] : undefined;
  let port = process.env.PORT || "3013";
  let key = getApiKey();
  let msg = "";
  let headless = false;
  let dryRun = false;
  let restore = false;
  let yes = false;
  let systemPrompt = "";
  let systemPromptFile = "";
  let additionalArgs: string[] = [];
  let preset = "";
  let maxConcurrentTasks: string | undefined;
  let pullPolicy: string | undefined;
  let containerEngine: string | undefined;
  let noAgentFs = false;
  let open = false;
  let showHelp = false;
  let dbPath = "";

  // Find if there's a "--" separator for additional args
  const separatorIndex = args.indexOf("--");
  const mainArgs = separatorIndex >= 0 ? args.slice(0, separatorIndex) : args;
  additionalArgs = separatorIndex >= 0 ? args.slice(separatorIndex + 1) : [];

  for (let i = 0; i < mainArgs.length; i++) {
    const arg = mainArgs[i];
    if (arg === "-p" || arg === "--port") {
      port = mainArgs[i + 1] || port;
      i++;
    } else if (arg === "-k" || arg === "--key") {
      key = mainArgs[i + 1] || key;
      i++;
    } else if (arg === "-m" || arg === "--msg") {
      msg = mainArgs[i + 1] || msg;
      i++;
    } else if (arg === "--headless") {
      headless = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--restore") {
      restore = true;
    } else if (arg === "-y" || arg === "--yes") {
      yes = true;
    } else if (arg === "--system-prompt") {
      systemPrompt = mainArgs[i + 1] || systemPrompt;
      i++;
    } else if (arg === "--system-prompt-file") {
      systemPromptFile = mainArgs[i + 1] || systemPromptFile;
      i++;
    } else if (arg === "--preset") {
      preset = mainArgs[i + 1] || preset;
      i++;
    } else if (arg?.startsWith("--preset=")) {
      preset = arg.slice("--preset=".length);
    } else if (arg === "--max-concurrent-tasks") {
      const value = mainArgs[i + 1];
      maxConcurrentTasks = value && !value.startsWith("-") ? value : "";
      if (value && !value.startsWith("-")) i++;
    } else if (arg?.startsWith("--max-concurrent-tasks=")) {
      maxConcurrentTasks = arg.slice("--max-concurrent-tasks=".length);
    } else if (arg === "--pull-policy") {
      const value = mainArgs[i + 1];
      pullPolicy = value && !value.startsWith("-") ? value : "";
      if (value && !value.startsWith("-")) i++;
    } else if (arg?.startsWith("--pull-policy=")) {
      pullPolicy = arg.slice("--pull-policy=".length);
    } else if (arg === "--container-engine") {
      const value = mainArgs[i + 1];
      containerEngine = value && !value.startsWith("-") ? value : "";
      if (value && !value.startsWith("-")) i++;
    } else if (arg?.startsWith("--container-engine=")) {
      containerEngine = arg.slice("--container-engine=".length);
    } else if (arg === "--no-agent-fs") {
      noAgentFs = true;
    } else if (arg === "--open") {
      open = true;
    } else if (arg === "--help" || arg === "-h") {
      showHelp = true;
    } else if (arg === "--db") {
      dbPath = mainArgs[i + 1] || dbPath;
      i++;
    }
  }

  return {
    command,
    port,
    key,
    msg,
    headless,
    dryRun,
    restore,
    yes,
    systemPrompt,
    systemPromptFile,
    additionalArgs,
    preset,
    maxConcurrentTasks,
    pullPolicy,
    containerEngine,
    noAgentFs,
    open,
    showHelp,
    dbPath,
  };
}

// --- Plain text help (no Ink, no terminal reset) ---

const COMMAND_HELP: Record<
  string,
  { usage: string; description: string; options: string; examples: string }
> = {
  controller: {
    usage: `${binName} controller --api-url <url> --kind docker [options]`,
    description: "Run a remote controller next to the worker infrastructure.",
    options: [
      "  --api-url <url>        Swarm API URL (default: MCP_BASE_URL)",
      "  Token: AGENT_SWARM_CONTROLLER_TOKEN environment variable",
      "  --kind <kind>         Runtime provider: docker, e2b, boxd (default: docker)",
      "  Keys: E2B_API_KEY or BOXD_API_KEY environment variable",
      "  --docker-host <url>   Docker Unix socket (or DOCKER_HOST)",
      "  --docker-network <n>  Worker network (or DOCKER_NETWORK)",
      "  -h, --help            Show this help",
    ].join("\n"),
    examples: `  ${binName} controller --api-url https://api.example.test --kind docker`,
  },
  onboard: {
    usage: `${binName} onboard [options]`,
    description:
      "Set up a new swarm from scratch using Docker Compose (or Podman with a Compose provider).\nInteractive wizard that collects credentials, generates docker-compose.yml + .env,\nstarts the stack, and verifies health.",
    options: [
      "  --dry-run              Preview what would be generated without writing",
      "  -y, --yes              Non-interactive mode (reads from env vars)",
      "  --preset <name>        Preset: full, dev, content, research, solo (required with --yes)",
      "  --max-concurrent-tasks <n>  Tasks per agent (1-100; default: lead 2, worker 1)",
      "  --pull-policy <policy> Pull policy: always, missing, never (default: always)",
      "  --container-engine <engine>  auto, docker, podman (default: $AGENT_SWARM_CONTAINER_ENGINE, else auto; auto prefers Docker)",
      "  --no-agent-fs          With --yes: skip the bundled agent-fs (files, Comb) and TEI (memory embeddings)",
      "  -h, --help             Show this help",
    ].join("\n"),
    examples: [
      `  ${binName} onboard`,
      `  ${binName} onboard --dry-run`,
      `  ${binName} onboard --yes --preset=full`,
      `  ${binName} onboard --yes --preset=dev`,
      `  ${binName} onboard --yes --preset=solo --no-agent-fs`,
      `  ${binName} onboard --container-engine=podman`,
      `  ANTHROPIC_API_KEY=sk-... ${binName} onboard --yes --preset=solo`,
    ].join("\n"),
  },
  connect: {
    usage: `${binName} connect [options]`,
    description:
      "Connect this project to an existing swarm.\nCreates .mcp.json and .claude/settings.local.json with server URL and API key.\nAuto-reads AGENT_SWARM_API_KEY (or legacy API_KEY) from .env if present.",
    options: [
      "  --dry-run              Show what would be changed without writing",
      "  --restore              Restore files from .bak backups",
      "  -y, --yes              Non-interactive mode (use env vars)",
      "  -h, --help             Show this help",
    ].join("\n"),
    examples: [
      `  ${binName} connect`,
      `  ${binName} connect --dry-run`,
      `  ${binName} connect -y`,
    ].join("\n"),
  },
  api: {
    usage: `${binName} api [options]`,
    description: "Start the API + MCP HTTP server.",
    options: [
      "  -p, --port <port>      Port to listen on (default: 3013)",
      "  -k, --key <key>        API key for authentication",
      "  --db <path>            Database file path (default: ./agent-swarm-db.sqlite)",
      "  -h, --help             Show this help",
    ].join("\n"),
    examples: [
      `  ${binName} api`,
      `  ${binName} api --port 8080 --key my-secret`,
      `  ${binName} api --db /data/swarm.sqlite`,
    ].join("\n"),
  },
  claude: {
    usage: `${binName} claude [options] [-- <args...>]`,
    description: "Run Claude CLI with optional message and headless mode.",
    options: [
      "  -m, --msg <message>    Message to send to Claude",
      "  --headless             Run in headless mode (stream JSON output)",
      "  -- <args...>           Additional arguments to pass to Claude CLI",
      "  -h, --help             Show this help",
    ].join("\n"),
    examples: [
      `  ${binName} claude`,
      `  ${binName} claude --headless -m "Hello"`,
      `  ${binName} claude -- --resume`,
    ].join("\n"),
  },
  worker: {
    usage: `${binName} worker [options] [-- <args...>]`,
    description: "Run Claude in headless loop mode as a worker agent.",
    options: [
      "  -m, --msg <prompt>          Custom prompt (default: /agent-swarm:start-worker)",
      "  --system-prompt <text>      Custom system prompt (appended to Claude)",
      "  --system-prompt-file <path> Read system prompt from file",
      "  -- <args...>                Additional arguments to pass to Claude CLI",
      "  -h, --help                  Show this help",
    ].join("\n"),
    examples: [
      `  ${binName} worker`,
      `  ${binName} worker -m "Custom prompt"`,
      `  ${binName} worker --system-prompt "You are a Python specialist"`,
    ].join("\n"),
  },
  lead: {
    usage: `${binName} lead [options] [-- <args...>]`,
    description: "Run Claude as lead agent in headless loop mode.\nSame options as worker.",
    options: [
      "  -m, --msg <prompt>          Custom prompt",
      "  --system-prompt <text>      Custom system prompt",
      "  --system-prompt-file <path> Read system prompt from file",
      "  -- <args...>                Additional arguments to pass to Claude CLI",
      "  -h, --help                  Show this help",
    ].join("\n"),
    examples: [`  ${binName} lead`].join("\n"),
  },
  docs: {
    usage: `${binName} docs [--open]`,
    description:
      "Show documentation URL.\nAll pages are also available in markdown format by appending .md to the URL.",
    options: [
      "  --open                 Open docs in default browser",
      "  -h, --help             Show this help",
    ].join("\n"),
    examples: [`  ${binName} docs`, `  ${binName} docs --open`].join("\n"),
  },
  hook: {
    usage: `${binName} hook`,
    description:
      "Handle Claude Code hook events from stdin.\nUsed internally by the agent-swarm hooks system.",
    options: "  -h, --help             Show this help",
    examples: `  ${binName} hook`,
  },
  "codex-hook": {
    usage: `${binName} codex-hook`,
    description:
      "Handle Codex CLI hook events from stdin (steering delivery, PR body leak guard).\nUsed internally by the codex hooks registered in the worker image.",
    options: "  -h, --help             Show this help",
    examples: `  ${binName} codex-hook`,
  },
  "session-summary-stdin": {
    usage: `${binName} session-summary-stdin`,
    description: "Generate a Claude session summary from a JSON request read over stdin.",
    options: "  Internal command; no user-facing options",
    examples: `  ${binName} session-summary-stdin`,
  },
  x: {
    usage: `${binName} x <target> [args]`,
    description:
      "Execute external command routes. Prototype target: composio routes HTTP requests to the Composio REST API using COMPOSIO_API_KEY.",
    options: [
      "  composio <method> <path>       Route to the Composio REST API",
      "  -h, --help                     Show this help",
    ].join("\n"),
    examples: [
      `  ${binName} x composio GET /tools`,
      `  ${binName} x composio POST /tools/execute/GITHUB_CREATE_AN_ISSUE --body '{"arguments":{}}'`,
    ].join("\n"),
  },
  scripts: {
    usage: `${binName} scripts reembed`,
    description: "Maintenance commands for reusable swarm scripts.",
    options: "  -h, --help             Show this help",
    examples: `  ${binName} scripts reembed`,
  },
  rbac: {
    usage: `${binName} rbac bootstrap | match-titles [--apply]`,
    description:
      "RBAC role management.\nbootstrap seeds built-in roles and assigns the default role where missing.\nmatch-titles reports approval roles and profile titles. Use --apply to update user roles.",
    options: "  -h, --help             Show this help",
    examples: `  ${binName} rbac bootstrap\n  ${binName} rbac match-titles`,
  },
  "db-copy": dbCopyHelp(binName ?? "agent-swarm"),
  "opencode-agent-fingerprint": {
    usage: "opencode-agent-fingerprint --dir <checkout> --agent <id>",
    description:
      "Inspect a repository-local native agent and print its approval fingerprint (no inference or approval write). Run only with trusted project config/plugins.",
    options:
      "--dir <checkout>  Native project directory\n--agent <id>      Exact native primary agent ID\n--raw-instructions  Include shared mirrors (only for hosts without private profile snapshots)",
    examples: "opencode-agent-fingerprint --dir /workspace/repo --agent team/reviewer",
  },
  "codex-login": {
    usage: `${binName} codex-login [options]`,
    description:
      "Authenticate Codex via ChatGPT OAuth (browser or manual paste).\nPrompts interactively for the target API URL and a best-effort masked API key, then stores credentials in the swarm API config store for deployed workers.",
    options: [
      "  --api-url <url>    Swarm API URL (default: MCP_BASE_URL or http://localhost:3013)",
      "  --api-key <key>    Swarm API key (default: AGENT_SWARM_API_KEY or API_KEY, falling back to 123123)",
      "  -h, --help         Show this help",
    ].join("\n"),
    examples: [
      `  ${binName} codex-login`,
      `  ${binName} codex-login --api-url https://swarm.example.com`,
      `  ${binName} codex-login --api-url https://swarm.example.com --api-key <api-key>`,
    ].join("\n"),
  },
  "antigravity-login": {
    usage: `${binName} antigravity-login [options]`,
    description:
      "Authenticate Google Antigravity via OAuth (local browser, remote code paste, or token file import).\nStores credentials in the swarm API config store (`antigravity_oauth_<n>`) for deployed workers.",
    options: [
      "  --api-url <url>        Swarm API URL (default: MCP_BASE_URL or http://localhost:3013)",
      "  --api-key <key>        Swarm API key (default: AGENT_SWARM_API_KEY or API_KEY, falling back to 123123)",
      "  --slot <n>             Target pool slot (0-100; default: next free slot)",
      "  --remote               Use remote code paste instead of local browser callback",
      "  --from-file [path]     Import an existing antigravity-oauth-token file",
      "  -h, --help             Show this help",
    ].join("\n"),
    examples: [
      `  ${binName} antigravity-login`,
      `  ${binName} antigravity-login --remote --api-url https://swarm.example.com`,
      `  ${binName} antigravity-login --from-file`,
    ].join("\n"),
  },
  "claude-managed-setup": {
    usage: `${binName} claude-managed-setup [options]`,
    description:
      "Bootstrap Anthropic Managed Agents for the swarm: create the cloud environment, upload plugin/commands/*.md skills, create the managed agent, and persist the resulting IDs to swarm_config so deployed workers restore them at boot. Prompts interactively for ANTHROPIC_API_KEY when not set in env. Idempotent — re-run with --force to recreate.",
    options: [
      "  --api-url <url>    Swarm API URL (default: MCP_BASE_URL or http://localhost:3013)",
      "  --api-key <key>    Swarm API key (default: AGENT_SWARM_API_KEY or API_KEY, falling back to 123123)",
      "  --force            Recreate Anthropic-side resources even if already configured",
      "  -h, --help         Show this help",
    ].join("\n"),
    examples: [
      `  ${binName} claude-managed-setup`,
      `  ${binName} claude-managed-setup --force`,
      `  ${binName} claude-managed-setup --api-url https://swarm.example.com`,
    ].join("\n"),
  },
  "ui-dev": {
    usage: `${binName} ui-dev (--app <id> | --page <id|slug> | --route <path>) [options]`,
    description:
      "Open a swarm app or page in the dashboard, already connected to the swarm API as a fixed user, with no repo checkout. Serves the dashboard of APP_URL (default https://app.agent-swarm.dev) on 127.0.0.1 and prints UI_DEV_READY {json} with the URL to open. Runs until SIGINT/SIGTERM. The UI acts with your swarm key: an action click or form submit writes to that API.",
    options: [
      "  --app <id>          Open /apps/<id>",
      "  --page <id|slug>    Open /pages/<id> (a slug resolves to the newest matching page)",
      "  --route <path>      Open any dashboard path",
      "  --api-url <url>     Swarm API (default MCP_BASE_URL). Another URL must be loopback",
      "  --as-email <email>  Dashboard user to view as (default: the first user with an email)",
      "  --port <n>          Local port (default 5274)",
      "  --json              Print only the ready JSON line",
      "  -h, --help          Show this help",
    ].join("\n"),
    examples: [
      `  ${binName} ui-dev --app <app-id>`,
      `  ${binName} ui-dev --page my-report --json`,
    ].join("\n"),
  },
  "worker-token": {
    usage: `${binName} worker-token <create|rotate|revoke> (--agent-id <id> | --name <name>) [options]`,
    description:
      "Manage the agent-bound token a worker runs on in place of the swarm API key. The token acts only as its agent. create and rotate print the new token to stdout once; messages go to stderr. Uses your operator swarm API key.",
    options: [
      "  --agent-id <id>    Agent the token is bound to",
      "  --name <name>      Agent name; create makes the agent when no agent has this name",
      "  --ttl-days <n>     Token lifetime (create, rotate). Default: no expiry",
      "  --grace-sec <n>    How long the old token keeps working after rotate (default 300)",
      "  --api-url <url>    Swarm API URL (default: MCP_BASE_URL or http://localhost:3013)",
      "  --api-key <key>    Operator swarm API key (default: AGENT_SWARM_API_KEY or API_KEY, falling back to 123123)",
      "  -h, --help         Show this help",
    ].join("\n"),
    examples: [
      `  ${binName} worker-token create --name worker-1`,
      `  ${binName} worker-token rotate --agent-id <agent-id> --grace-sec 600`,
      `  ${binName} worker-token revoke --agent-id <agent-id>`,
    ].join("\n"),
  },
  e2b: {
    usage: `${binName} e2b <subcommand> [options]`,
    description:
      "Build Agent Swarm E2B templates and start API/worker sandboxes on demand for CI or Dockerless environments.",
    options: [
      "  build-template --role api|worker    Build or rebuild an E2B template",
      "  delete-template <template...>        Delete E2B templates",
      "  publish-template <template...>       Publish E2B templates",
      "  unpublish-template <template...>     Make E2B templates private",
      "  start-api --template <name>          Start the API in an E2B sandbox",
      "  start-worker --api-url <url>         Start a worker against a public API URL",
      "  start-stack                          Start API + lead + N workers (wizard on a TTY)",
      "  list                                 List dispatcher sandboxes",
      "  swarms list|info|kill|add|logs       Group/inspect/teardown/grow/tail swarms by slug",
      "  extend <sandbox-id...>               Extend a sandbox TTL (--timeout-sec <s>)",
      "  kill <sandbox-id...> | --all         Clean up sandboxes (--all sweeps the fleet)",
      "",
      "  swarms options:",
      "  swarms list                          Group sandboxes by metadata.swarm slug",
      "  swarms info <slug>                   API URL, key source (masked), roles, TTL, health",
      "  swarms kill <slug> | --all           Tear down a swarm (API last), or every swarm",
      "  swarms add <slug> [--workers <n>]    Add worker(s)/--add-lead to an existing swarm",
      "  swarms logs <slug> [--role r]        Stream a sandbox entrypoint log (--follow to tail)",
      "  --reveal-key                         Embed the swarm key in the dashboard deep-link (raw)",
      "",
      "  start-stack options:",
      "  --swarm <slug>                       Swarm name/slug (wizard + echoed one-shot command)",
      "  --workers <n>                        Worker count (default 1)",
      "  --no-lead                            Legacy topology: API + N workers, no lead",
      "  --lead-agent-id <id>                 Lead agent ID (default e2b-lead-<sandbox-id>)",
      "  --yes / --non-interactive            Skip the wizard; use flags + defaults (headless)",
      "  --integrations <csv>                 Allowlist of integrations to keep on",
      "  --no-slack|github|jira|linear        Disable an integration (sets API <NAME>_DISABLE)",
      "",
      "  --provider <name>                    Harness provider for workers (default claude)",
      "  --timeout-sec <s>                    Sandbox TTL (default 3600)",
      "  --env-file / --secret                Shared env/secrets applied to all roles (repeatable)",
      "  --<api|lead|worker>-env-file <path>  Role-scoped env file, layers on the shared one (repeatable)",
      "  --<api|lead|worker>-secret KEY=VAL   Role-scoped secret, layers on the shared one (repeatable)",
      "  --json                               Machine-readable output",
      "  --dry-run                            Derive planned work without touching E2B",
      "  -h, --help                           Show this help",
    ].join("\n"),
    examples: [
      `  ${binName} e2b build-template --role worker`,
      `  ${binName} e2b start-worker --api-url https://swarm.example.com --api-key "$SWARM_API_KEY"`,
      `  ${binName} e2b start-stack --yes --swarm demo --workers 2 --api-key "$SWARM_API_KEY"`,
      `  ${binName} e2b start-stack --yes --no-lead --workers 2 --swarm demo`,
    ].join("\n"),
  },
};

function printHelp(command?: string) {
  if (command && command !== "help" && COMMAND_HELP[command]) {
    const cmd = COMMAND_HELP[command];
    console.log(`\n${binName} ${command} — v${pkg.version}\n`);
    console.log(cmd.description);
    console.log(`\nUsage:\n  ${cmd.usage}\n`);
    console.log(`Options:\n${cmd.options}\n`);
    console.log(`Examples:\n${cmd.examples}\n`);
    return;
  }

  // General help
  console.log(`\n${binName} v${pkg.version}`);
  console.log(`${pkg.description}\n`);
  console.log(`Usage: ${binName} <command> [options]\n`);
  console.log("Commands:");
  const commands = [
    ["onboard", "Set up a new swarm from scratch (Docker Compose)"],
    ["connect", "Connect this project to an existing swarm"],
    ["worker", "Run Claude in headless loop mode"],
    ["lead", "Run Claude as lead agent in headless loop"],
    ["api", "Start the API + MCP HTTP server"],
    ["controller", "Run a remote runtime controller"],
    ["claude", "Run Claude CLI"],
    ["hook", "Handle Claude Code hook events (stdin)"],
    ["codex-hook", "Handle Codex CLI hook events (stdin, steering delivery)"],
    ["session-summary-stdin", "Generate a Claude session summary (internal, stdin)"],
    ["x", "Execute external command routes"],
    ["scripts", "Reusable scripts maintenance"],
    ["rbac", "RBAC role management (bootstrap, match-titles)"],
    ["db-copy", "Copy a SQLite database into an empty Postgres database"],
    ["opencode-agent-fingerprint", "Inspect a native agent definition for administrator approval"],
    ["docs", "Open documentation (--open to launch in browser)"],
    ["codex-login", "Authenticate Codex via ChatGPT OAuth"],
    ["antigravity-login", "Authenticate Google Antigravity via OAuth"],
    ["claude-managed-setup", "Bootstrap Anthropic Managed Agents (agent + env + skills)"],
    ["worker-token", "Mint, rotate, or revoke an agent-bound worker token"],
    ["ui-dev", "Open a swarm app or page in a pre-connected dashboard"],
    ["e2b", "Build templates and start E2B API/worker sandboxes"],
    ["version", "Show version number"],
    ["help", "Show this help message"],
  ];
  for (const entry of commands) {
    console.log(`  ${(entry[0] ?? "").padEnd(22)} ${entry[1] ?? ""}`);
  }
  console.log(`\nRun '${binName} <command> --help' for details on a specific command.\n`);
}

function McpServer({ port, apiKey, dbPath }: { port: string; apiKey: string; dbPath: string }) {
  const [status, setStatus] = useState<"starting" | "running" | "error">("starting");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    process.env.PORT = port;
    setApiKey(apiKey);
    if (dbPath) {
      process.env.DATABASE_PATH = dbPath;
    }

    import("./http.ts")
      .then(() => {
        setStatus("running");
      })
      .catch((err) => {
        setStatus("error");
        setError(err.message);
      });
  }, [port, apiKey, dbPath]);

  if (status === "error") {
    return (
      <Box flexDirection="column" padding={1}>
        <Text color="red">✗ Failed to start API server</Text>
        {error && <Text dimColor>{error}</Text>}
      </Box>
    );
  }

  if (status === "starting") {
    return (
      <Box padding={1}>
        <Spinner label="Starting API server..." />
      </Box>
    );
  }

  return (
    <Box flexDirection="column" padding={1}>
      <Box>
        <Text color="green">✓ </Text>
        <Text>API server running on </Text>
        <Text color="cyan" bold>
          http://localhost:{port}/mcp
        </Text>
      </Box>
      {apiKey && <Text dimColor>API key authentication enabled</Text>}
      <Text dimColor>Press Ctrl+C to stop</Text>
    </Box>
  );
}

interface ClaudeRunnerProps {
  msg: string;
  headless: boolean;
  additionalArgs: string[];
}

function ClaudeRunner({ msg, headless, additionalArgs }: ClaudeRunnerProps) {
  const { exit } = useApp();

  useEffect(() => {
    import("./claude.ts")
      .then(({ runClaude }) =>
        runClaude({
          msg,
          headless,
          additionalArgs,
        }),
      )
      .then(() => exit())
      .catch((err) => exit(err));
  }, [msg, headless, additionalArgs, exit]);

  return null;
}

interface RunnerProps {
  prompt: string;
  systemPrompt: string;
  systemPromptFile: string;
  additionalArgs: string[];
}

function WorkerRunner({ prompt, systemPrompt, systemPromptFile, additionalArgs }: RunnerProps) {
  const { exit } = useApp();

  useEffect(() => {
    // Inside the effect, not before render(): Ink's console patch would
    // replace a wrap installed earlier.
    installConsoleScrub();
    import("./commands/worker.ts")
      .then(({ runWorker }) =>
        runWorker({
          prompt: prompt || undefined,
          systemPrompt: systemPrompt || undefined,
          systemPromptFile: systemPromptFile || undefined,
          additionalArgs,
          logsDir: "./logs",
        }),
      )
      .catch((err) => {
        console.error("[error] Worker encountered an error:", err);
        exit(err);
      });
    // Note: runWorker runs indefinitely, so we don't call exit() on success
  }, [prompt, systemPrompt, systemPromptFile, additionalArgs, exit]);

  return null;
}

function LeadRunner({ prompt, systemPrompt, systemPromptFile, additionalArgs }: RunnerProps) {
  const { exit } = useApp();

  useEffect(() => {
    // Inside the effect, not before render(): Ink's console patch would
    // replace a wrap installed earlier.
    installConsoleScrub();
    import("./commands/lead.ts")
      .then(({ runLead }) =>
        runLead({
          prompt: prompt || undefined,
          systemPrompt: systemPrompt || undefined,
          systemPromptFile: systemPromptFile || undefined,
          additionalArgs,
          logsDir: "./logs",
        }),
      )
      .catch((err) => {
        console.error("[error] Lead encountered an error:", err);
        exit(err);
      });
    // Note: runLead runs indefinitely, so we don't call exit() on success
  }, [prompt, systemPrompt, systemPromptFile, additionalArgs, exit]);

  return null;
}

function LazyComponent<TProps extends object>({
  load,
  props,
}: {
  load: () => Promise<ComponentType<TProps>>;
  props: TProps;
}) {
  const { exit } = useApp();
  const [Component, setComponent] = useState<ComponentType<TProps> | null>(null);

  useEffect(() => {
    let cancelled = false;

    load()
      .then((loaded) => {
        if (!cancelled) setComponent(() => loaded);
      })
      .catch((err) => exit(err));

    return () => {
      cancelled = true;
    };
  }, [load, exit]);

  if (!Component) {
    return (
      <Box padding={1}>
        <Spinner label="Loading..." />
      </Box>
    );
  }

  return createElement(Component, props);
}

const loadOnboard = () => import("./commands/onboard.tsx").then(({ Onboard }) => Onboard);
const loadConnect = () => import("./commands/setup.tsx").then(({ Setup }) => Setup);

function UnknownCommand({ command }: { command: string }) {
  const { exit } = useApp();
  useEffect(() => {
    exit(new Error(`Unknown command: ${command}`));
  }, [exit, command]);

  return (
    <Box flexDirection="column" padding={1}>
      <Text color="red">Unknown command: {command}</Text>
      <Text dimColor>Run '{binName} help' for usage information</Text>
    </Box>
  );
}

function App({ args }: { args: ParsedArgs }) {
  const {
    command,
    port,
    key,
    msg,
    headless,
    dryRun,
    restore,
    yes,
    systemPrompt,
    systemPromptFile,
    additionalArgs,
    preset,
    maxConcurrentTasks,
    pullPolicy,
    containerEngine,
    noAgentFs,
  } = args;

  switch (command) {
    case "onboard":
      return (
        <LazyComponent
          load={loadOnboard}
          props={{
            dryRun,
            yes,
            preset: preset || undefined,
            maxConcurrentTasks,
            pullPolicy,
            containerEngine,
            noAgentFs,
          }}
        />
      );
    case "connect":
      return <LazyComponent load={loadConnect} props={{ dryRun, restore, yes }} />;
    case "api":
      return <McpServer port={port} apiKey={key} dbPath={args.dbPath} />;
    case "claude":
      return <ClaudeRunner msg={msg} headless={headless} additionalArgs={additionalArgs} />;
    case "worker":
      return (
        <WorkerRunner
          prompt={msg}
          systemPrompt={systemPrompt}
          systemPromptFile={systemPromptFile}
          additionalArgs={additionalArgs}
        />
      );
    case "lead":
      return (
        <LeadRunner
          prompt={msg}
          systemPrompt={systemPrompt}
          systemPromptFile={systemPromptFile}
          additionalArgs={additionalArgs}
        />
      );
    // version, help, docs handled before render()
    default:
      return <UnknownCommand command={command ?? ""} />;
  }
}

const args = parseArgs(process.argv.slice(2));

// Commands that send AGENT_SWARM_API_HEADERS check it up front: some of their API
// calls catch fetch errors, and a bad value must fail loudly, not look like a network error.
const API_HEADERS_COMMANDS = new Set([
  "codex-login",
  "antigravity-login",
  "claude-managed-setup",
  "worker-token",
  "ui-dev",
]);
if (!args.showHelp && args.command && API_HEADERS_COMMANDS.has(args.command)) {
  const { ApiHeadersError, readApiHeaders } = await import("./utils/swarm-api-fetch");
  try {
    readApiHeaders();
  } catch (error) {
    if (!(error instanceof ApiHeadersError)) throw error;
    console.error(`${binName} ${args.command}: ${error.message}`);
    process.exit(1);
  }
}

// Handle non-UI commands separately (plain stdout, no Ink)
if (args.showHelp || args.command === "help" || args.command === undefined) {
  printHelp(args.showHelp ? args.command : undefined);
  process.exit(0);
} else if (args.command === "version") {
  console.log(`${binName} v${pkg.version}`);
  process.exit(0);
} else if (
  (args.command === "onboard" ||
    args.command === "controller" ||
    args.command === "db-copy" ||
    args.command === "ui-dev") &&
  !process.versions.bun
) {
  // The published bin uses Node, but these commands require Bun APIs.
  const { spawnSync } = await import("node:child_process");
  const result = spawnSync("bun", process.argv.slice(1), { stdio: "inherit" });
  if (result.error) {
    console.error(
      `${args.command === "onboard" ? "Onboarding" : args.command === "controller" ? "Controller" : args.command} requires Bun. Install Bun from https://bun.sh, then retry this command.`,
    );
  }
  process.exit(result.status ?? 1);
} else if (args.command === "docs") {
  const docsUrl = "https://docs.agent-swarm.dev";
  console.log(`\n${binName} docs — v${pkg.version}\n`);
  console.log(`Documentation: ${docsUrl}\n`);
  console.log("All pages are also available in markdown format by appending .md to the URL.");
  console.log(`Example: ${docsUrl}/getting-started.md\n`);
  if (args.open) {
    await Bun.$`open ${docsUrl}`.quiet().catch(() => {
      console.log(`Could not open browser. Visit: ${docsUrl}`);
    });
  }
  process.exit(0);
} else if (args.command === "hook") {
  const { runHook } = await import("./commands/hook.ts");
  await runHook();
} else if (args.command === "codex-hook") {
  const { handleCodexHook } = await import("./hooks/codex-hook.ts");
  await handleCodexHook();
  // Exit code 2 from the PreToolUse guard blocks the tool call.
  process.exit(process.exitCode ?? 0);
} else if (args.command === "session-summary-stdin") {
  const { runSessionSummaryFromStdin } = await import("./hooks/hook.ts");
  await runSessionSummaryFromStdin();
  process.exit(process.exitCode ?? 0);
} else if (args.command === "x") {
  const xArgs = process.argv.slice(process.argv.indexOf("x") + 1);
  const { runXCommand } = await import("./commands/x");
  await runXCommand(xArgs);
} else if (args.command === "scripts") {
  const scriptsArgs = process.argv.slice(process.argv.indexOf("scripts") + 1);
  if (args.showHelp || scriptsArgs[0] !== "reembed") {
    printHelp("scripts");
    process.exit(scriptsArgs[0] === "reembed" || args.showHelp ? 0 : 1);
  }
  const { runScriptsMaintenanceCommand } = await import("./be/scripts/maintenance");
  await runScriptsMaintenanceCommand(scriptsArgs);
  console.log("Scripts re-embedded.");
} else if (args.command === "rbac") {
  const rbacArgs = process.argv.slice(process.argv.indexOf("rbac") + 1);
  const isValidRbacCommand =
    (rbacArgs.length === 1 && ["bootstrap", "match-titles"].includes(rbacArgs[0] ?? "")) ||
    (rbacArgs.length === 2 && rbacArgs[0] === "match-titles" && rbacArgs[1] === "--apply");
  if (args.showHelp || !isValidRbacCommand) {
    printHelp("rbac");
    process.exit(args.showHelp ? 0 : 1);
  }
  try {
    const { runRbacCliCommand } = await import("./be/rbac-roles");
    await runRbacCliCommand(rbacArgs);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const url = process.env.DATABASE_URL?.trim();
    console.error(scrubSecrets(url ? message.replaceAll(url, "[REDACTED:DATABASE_URL]") : message));
    process.exitCode = 1;
  }
} else if (args.command === "opencode-agent-fingerprint") {
  const { opencodeAgentFingerprintCommand } = await import("./commands/opencode-agent-fingerprint");
  try {
    await opencodeAgentFingerprintCommand(
      process.argv.slice(process.argv.indexOf(args.command) + 1),
    );
  } catch (error) {
    console.error(scrubSecrets(error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  }
} else if (args.command === "db-copy") {
  const copyArgs = process.argv.slice(process.argv.indexOf("db-copy") + 1);
  const { runDataCopyCommand } = await import("./be/data-copy-command");
  process.exit(await runDataCopyCommand(copyArgs));
} else if (args.command === "codex-login") {
  const { runCodexLogin } = await import("./commands/codex-login");
  const codexLoginArgs = process.argv.slice(process.argv.indexOf("codex-login") + 1);
  await runCodexLogin(codexLoginArgs);
} else if (args.command === "antigravity-login") {
  const { runAntigravityLogin } = await import("./commands/antigravity-login");
  const agyLoginArgs = process.argv.slice(process.argv.indexOf("antigravity-login") + 1);
  await runAntigravityLogin(agyLoginArgs);
} else if (args.command === "codex-session-runner") {
  // Internal subcommand — invoked by CodexSubprocessSession to host a single
  // codex session in a throwaway subprocess. See src/commands/codex-session-runner.ts
  // for the rationale (Picateclas spawn-OOM permanent fix, 2026-05-28).
  const { runCodexSessionRunner } = await import("./commands/codex-session-runner");
  await runCodexSessionRunner();
} else if (args.command === "claude-managed-setup") {
  const { runClaudeManagedSetup } = await import("./commands/claude-managed-setup");
  const setupArgs = process.argv.slice(process.argv.indexOf("claude-managed-setup") + 1);
  await runClaudeManagedSetup(setupArgs);
} else if (args.command === "worker-token") {
  const { runWorkerToken } = await import("./commands/worker-token");
  const tokenArgs = process.argv.slice(process.argv.indexOf("worker-token") + 1);
  process.exit(await runWorkerToken(tokenArgs));
} else if (args.command === "ui-dev") {
  const { runUiDev } = await import("./commands/ui-dev");
  process.exit(await runUiDev(process.argv.slice(process.argv.indexOf("ui-dev") + 1)));
} else if (args.command === "e2b") {
  const { runE2BCommand } = await import("./commands/e2b");
  const e2bArgs = process.argv.slice(process.argv.indexOf("e2b") + 1);
  await runE2BCommand(e2bArgs);
} else if (args.command === "controller") {
  const { runController } = await import("./commands/controller");
  await runController(process.argv.slice(process.argv.indexOf("controller") + 1));
} else {
  render(<App args={args} />);
}
