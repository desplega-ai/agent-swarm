import { resolve } from "node:path";
import {
  fxModelRoute,
  openAICompatibleBaseUrlVars,
  openAICompatibleKeyVars,
  providerForModel,
  providerKeyVars,
} from "@desplega/model-catalog";
import { loadCodexAuthChain, persistCodexAuthChain } from "./codex-auth-chain";
import type { ApiClient } from "./http";
import { asRecord, expect, expectStatus, pollUntil } from "./http";
import { knownSecrets, redactSecrets } from "./redact";
import type { HarnessAttempt, HarnessCost, HarnessFailureKind, HarnessResult } from "./report";
import { usd } from "./report";
import { minimalEnv, repoRoot, tailLog } from "./sut";

const DEFAULT_MODELS: Record<string, string> = {
  claude: "claude-sonnet-5",
  codex: "gpt-5.6-luna",
  pi: "openrouter/deepseek/deepseek-v4-flash",
  opencode: "openrouter/deepseek/deepseek-v4-flash",
  dsh: "openrouter/deepseek/deepseek-v4.1-flash",
  // Amp's cheapest mode (GLM-5.3 Flash when verified live).
  amp: "low",
  // The cheapest model Cursor.models.list() offers our account.
  cursor: "gpt-5.4-nano",
  // xAI's cheapest model since `grok-build-0.1` retired.
  grok: "grok-4.3",
  // The cheapest OpenRouter model verified live under fx 0.0.15.
  fx: "openrouter/openai/gpt-5-mini",
  // The generic ACP provider on its opencode target (`opencode acp`).
  acp: "openrouter/deepseek/deepseek-v4-flash",
};
// OpenAI-compatible registry providers: keys (canonical and alias) and their
// `<ID>_BASE_URL` overrides, forwarded to pi/opencode workers.
const OPENAI_COMPATIBLE_KEYS = [...openAICompatibleKeyVars(), ...openAICompatibleBaseUrlVars()];

/** Key requirement for a registry `<id>/*` model on pi/opencode, else null. */
function openAICompatibleKeyRequirement(model: string): { ok: boolean; message: string } | null {
  const provider = providerForModel(model);
  if (!provider) return null;
  const names = providerKeyVars(provider);
  return {
    ok: names.some((name) => !!process.env[name]),
    message: `${provider.id}/* models require ${names.join(" or ")}`,
  };
}

const PROVIDER_CREDENTIAL_KEYS = {
  claude: { keys: ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"], fallbackKeys: [] },
  codex: { keys: ["CODEX_OAUTH", "OPENAI_API_KEY"], fallbackKeys: [] },
  pi: {
    keys: ["OPENROUTER_API_KEY", "OPENROUTER_BASE_URL", ...OPENAI_COMPATIBLE_KEYS],
    fallbackKeys: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"],
  },
  opencode: {
    keys: ["OPENROUTER_API_KEY", "OPENROUTER_BASE_URL", ...OPENAI_COMPATIBLE_KEYS],
    fallbackKeys: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"],
  },
  dsh: {
    keys: ["OPENROUTER_API_KEY", "OPENROUTER_BASE_URL", "DEEPSEEK_API_KEY", "DSH_BINARY"],
    fallbackKeys: [],
  },
  amp: { keys: ["AMP_API_KEY", "AMP_BINARY"], fallbackKeys: [] },
  cursor: { keys: ["CURSOR_API_KEY"], fallbackKeys: [] },
  grok: {
    keys: [
      "GROK_BUILD_API_KEY",
      "XAI_API_KEY",
      "GROK_BINARY",
      "OPENROUTER_API_KEY",
      "OPENROUTER_BASE_URL",
    ],
    fallbackKeys: [],
  },
  fx: { keys: ["OPENROUTER_API_KEY", "OPENAI_API_KEY", "AI_GATEWAY_API_KEY"], fallbackKeys: [] },
  acp: {
    keys: ["OPENROUTER_API_KEY", "OPENROUTER_BASE_URL", ...OPENAI_COMPATIBLE_KEYS],
    fallbackKeys: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"],
  },
} as const;
type HarnessChild = Bun.Subprocess<"ignore", "pipe", "pipe">;

export type ClaudeTransport = "cli" | "sdk";

function claudeTransportFromEnv(
  env: Record<string, string | undefined> = process.env,
): ClaudeTransport {
  const raw = env.E2E_CLAUDE_TRANSPORT?.trim();
  if (!raw || raw === "cli") return "cli";
  if (raw === "sdk") return "sdk";
  throw new Error("E2E_CLAUDE_TRANSPORT must be cli or sdk");
}

const activeChildren = new Set<HarnessChild>();

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function drain(stream: ReadableStream<Uint8Array>, writer: Bun.FileSink) {
  return (async () => {
    for await (const chunk of stream) writer.write(chunk);
  })();
}

async function stopChild(child: HarnessChild): Promise<void> {
  if (child.exitCode === null) {
    child.kill("SIGTERM");
    await Promise.race([child.exited, Bun.sleep(10_000)]);
  }
  if (child.exitCode === null) {
    child.kill("SIGKILL");
    await child.exited.catch(() => {});
  }
  activeChildren.delete(child);
}

export async function stopHarnessChildren(): Promise<void> {
  await Promise.all([...activeChildren].map(stopChild));
}

function modelFor(provider: string): string {
  const key = `E2E_MODEL_${provider.toUpperCase()}`;
  return process.env[key] || DEFAULT_MODELS[provider] || "";
}

function workerEnv(
  provider: string,
  agentId: string,
  baseUrl: string,
  apiKey: string,
  model: string,
  homeDir: string,
) {
  const env: Record<string, string> = {
    ...minimalEnv(),
    HOME: homeDir,
    SWARM_WORKSPACE_DIR: `${homeDir}/workspace`,
    LOG_DIR: `${homeDir}/logs`,
    AGENT_ID: agentId,
    MCP_BASE_URL: baseUrl,
    API_KEY: apiKey,
    AGENT_SWARM_API_KEY: apiKey,
    HARNESS_PROVIDER: provider,
    AGENT_ROLE: "worker",
    MODEL_OVERRIDE: model,
    MAX_CONCURRENT_TASKS: "1",
    SLACK_DISABLE: "true",
    GITHUB_DISABLE: "true",
    DISABLE_AUTOUPDATER: "1",
    STARTUP_SCRIPT_STRICT: "false",
  };
  const credentialPolicy =
    PROVIDER_CREDENTIAL_KEYS[provider as keyof typeof PROVIDER_CREDENTIAL_KEYS];
  const credentialKeys = [
    ...credentialPolicy.keys,
    ...(process.env.OPENROUTER_API_KEY ? [] : credentialPolicy.fallbackKeys),
  ];
  for (const key of [...credentialKeys, "PI_PACKAGE_DIR", "CODEX_PATH_OVERRIDE"]) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  if (provider === "claude" && process.env.E2E_CLAUDE_BINARY) {
    env.CLAUDE_BINARY = process.env.E2E_CLAUDE_BINARY;
  }
  if (provider === "acp") env.ACP_TARGET = "opencode";
  return env;
}

function requireCredential(provider: string): void {
  const directKey =
    provider === "pi" || provider === "opencode" || provider === "acp"
      ? openAICompatibleKeyRequirement(modelFor(provider))
      : null;
  if (directKey) {
    expect(directKey.ok, directKey.message);
  } else if (provider === "claude") {
    expect(
      process.env.CLAUDE_CODE_OAUTH_TOKEN || process.env.ANTHROPIC_API_KEY,
      "Claude requires CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY",
    );
  } else if (provider === "codex") {
    expect(
      process.env.CODEX_OAUTH || process.env.OPENAI_API_KEY,
      "Codex requires CODEX_OAUTH or OPENAI_API_KEY",
    );
  } else if (provider === "pi") {
    expect(
      process.env.OPENROUTER_API_KEY || process.env.ANTHROPIC_API_KEY,
      "Pi requires OPENROUTER_API_KEY or ANTHROPIC_API_KEY",
    );
  } else if (provider === "dsh") {
    const key = modelFor(provider).startsWith("openrouter/")
      ? "OPENROUTER_API_KEY"
      : "DEEPSEEK_API_KEY";
    expect(process.env[key], `Dsh requires ${key} for the selected model`);
    expect(
      Bun.which(process.env.DSH_BINARY || "dsh"),
      "Dsh requires a preinstalled dsh executable",
    );
  } else if (provider === "cursor") {
    expect(process.env.CURSOR_API_KEY, "Cursor requires CURSOR_API_KEY");
  } else if (provider === "grok" && process.env.GROK_BUILD_API_KEY) {
    // A Grok Build plan runs on the SDK: no grok executable. Name a plan model in E2E_MODEL_GROK.
  } else if (provider === "grok") {
    const key = modelFor(provider).startsWith("openrouter/") ? "OPENROUTER_API_KEY" : "XAI_API_KEY";
    expect(process.env[key], `Grok requires ${key} for the selected model`);
    expect(
      Bun.which(process.env.GROK_BINARY || "grok"),
      "Grok requires a preinstalled grok executable",
    );
  } else if (provider === "fx") {
    const route = fxModelRoute(modelFor(provider));
    if ("error" in route) throw new Error(route.error);
    expect(process.env[route.keyVar], `fx requires ${route.keyVar} for the selected model`);
    expect(Bun.which("fx"), "fx requires a preinstalled fx executable");
  } else if (provider === "amp") {
    expect(process.env.AMP_API_KEY, "Amp requires AMP_API_KEY");
    expect(
      Bun.which(process.env.AMP_BINARY || "amp"),
      "Amp requires a preinstalled amp executable",
    );
  } else if (provider === "antigravity") {
    expect(
      process.env.ANTIGRAVITY_OAUTH ||
        process.env.GEMINI_API_KEY ||
        process.env.AGY_ADC_AUTH === "true",
      "Antigravity requires ANTIGRAVITY_OAUTH, GEMINI_API_KEY, or AGY_ADC_AUTH=true",
    );
    expect(
      Bun.which(process.env.AGY_BINARY || process.env.ANTIGRAVITY_BINARY || "agy"),
      "Antigravity requires a preinstalled agy executable",
    );
  } else if (provider === "opencode" || provider === "acp") {
    expect(
      process.env.OPENROUTER_API_KEY || process.env.ANTHROPIC_API_KEY || process.env.OPENAI_API_KEY,
      `${provider} requires OPENROUTER_API_KEY, ANTHROPIC_API_KEY, or OPENAI_API_KEY`,
    );
  }
  if (provider === "acp") {
    expect(Bun.which("opencode"), "acp requires a preinstalled opencode executable");
  }
}

function codexOAuthAuthJson(raw = process.env.CODEX_OAUTH!): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("CODEX_OAUTH must be valid JSON");
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error("CODEX_OAUTH must be a JSON object");
  }
  const credentials = parsed as Record<string, unknown>;
  if (typeof credentials.access !== "string" || !credentials.access) {
    throw new Error("CODEX_OAUTH missing access field");
  }
  if (typeof credentials.refresh !== "string") {
    throw new Error("CODEX_OAUTH missing refresh field");
  }
  if (
    typeof credentials.expires !== "number" ||
    !Number.isFinite(credentials.expires) ||
    Number.isNaN(new Date(credentials.expires).getTime())
  ) {
    throw new Error("CODEX_OAUTH missing expires field");
  }
  if (typeof credentials.accountId !== "string" || !credentials.accountId) {
    throw new Error("CODEX_OAUTH missing accountId field");
  }
  return JSON.stringify({
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: {
      id_token: credentials.access,
      access_token: credentials.access,
      refresh_token: credentials.refresh,
      account_id: credentials.accountId,
    },
    // Deliberately mirrors credentialsToAuthJson: the black-box runner
    // cannot import src/. Keep refresh time distinct from token expiry.
    last_refresh: new Date().toISOString(),
    expires: credentials.expires,
  });
}

/** Seeds the temp HOME for one attempt and returns the session workspace directory. */
/**
 * Renders a seeded skill's SKILL.md frontmatter + body. Deliberately duplicated
 * from src/be/seed-skills/render.ts (rather than imported) — scripts/e2e is a
 * black-box HTTP/MCP/Bun-only runner (scripts/check-e2e-boundary.sh forbids
 * importing from src/). Keep in sync if the seeded-skill frontmatter shape changes.
 */
function renderSkill(config: { name: string; description: string }, body: string): string {
  return `---\nname: ${config.name}\ndescription: ${JSON.stringify(config.description)}\n---\n\n${body.trim()}\n`;
}

async function prepareHarnessHome(homeDir: string, provider: string): Promise<string> {
  const claudeDir = `${homeDir}/.claude/skills/work-on-task`;
  const piDir = `${homeDir}/.pi/agent/skills/work-on-task`;
  const codexDir = `${homeDir}/.codex/skills/work-on-task`;
  const opencodeDir = `${homeDir}/.opencode/skills/work-on-task`;
  const agentsDir = `${homeDir}/.agents/skills/work-on-task`;
  const workspaceDir = `${homeDir}/workspace`;
  await Bun.$`mkdir -p ${homeDir}/logs ${workspaceDir} ${claudeDir} ${piDir} ${codexDir} ${opencodeDir} ${agentsDir}`.quiet();
  const skillTemplateDir = `${repoRoot}/templates/skills/work-on-task`;
  const config = (await Bun.file(`${skillTemplateDir}/config.json`).json()) as {
    name: string;
    description: string;
  };
  const body = await Bun.file(`${skillTemplateDir}/content.md`).text();
  const skill = renderSkill(config, body);
  await Promise.all([
    Bun.write(`${claudeDir}/SKILL.md`, skill),
    Bun.write(`${piDir}/SKILL.md`, skill),
    Bun.write(`${codexDir}/SKILL.md`, skill),
    Bun.write(`${opencodeDir}/SKILL.md`, skill),
    Bun.write(`${agentsDir}/SKILL.md`, skill),
  ]);
  if (provider === "codex" && process.env.CODEX_OAUTH) {
    const authPath = `${homeDir}/.codex/auth.json`;
    // The CLI rotates its refresh token after access expiry, and the seeded one is then dead.
    // Start from the chain an earlier attempt or night persisted; the seed only starts a chain.
    await Bun.write(authPath, await codexStartingAuth(console.warn));
    await Bun.$`chmod 600 ${authPath}`.quiet();
  } else if (provider === "codex" && process.env.OPENAI_API_KEY) {
    const login = Bun.spawn(["codex", "login", "--with-api-key"], {
      env: { ...minimalEnv(), HOME: homeDir },
      stdin: "pipe",
      stdout: "ignore",
      stderr: "pipe",
    });
    login.stdin.write(process.env.OPENAI_API_KEY);
    login.stdin.end();
    const stderr = await new Response(login.stderr).text();
    const exitCode = await login.exited;
    expect(exitCode === 0, `codex login failed: ${stderr.slice(0, 300)}`);
  }
  if (process.getuid?.() === 0 && Bun.which("gosu")) {
    await Bun.$`chown -R worker:worker ${homeDir}`.quiet();
  }
  return workspaceDir;
}

/**
 * gosu resets HOME to the target user's passwd entry (/home/worker), which
 * hides the temp HOME this leg seeded: auth.json, skills, logs. Re-apply HOME
 * after the user switch so file-based credentials such as the chatgpt-mode
 * codex auth.json are found.
 */
export function workerCommand(homeDir: string): string[] {
  const command = process.env.E2E_WORKER_BINARY
    ? [process.env.E2E_WORKER_BINARY, "worker"]
    : ["bun", "run", "src/cli.tsx", "worker"];
  return process.getuid?.() === 0 && Bun.which("gosu")
    ? ["gosu", "worker", "env", `HOME=${homeDir}`, ...command]
    : command;
}

/** E2E_CODEX_AUTH_STATE names the sealed chain file the nightly carries in the Actions cache. */
function codexAuthStatePath(): string | undefined {
  const path = process.env.E2E_CODEX_AUTH_STATE;
  return path ? resolve(repoRoot, path) : undefined;
}

async function codexStartingAuth(warn?: (message: string) => void): Promise<string> {
  return (
    (await loadCodexAuthChain(codexAuthStatePath(), process.env.CODEX_OAUTH, warn)) ??
    codexOAuthAuthJson()
  );
}

async function codexCredentialExpiry(): Promise<string | undefined> {
  if (!process.env.CODEX_OAUTH) return undefined;
  // A carried chain refreshes itself, so only an unstarted seed has an expiry worth a warning.
  if (await loadCodexAuthChain(codexAuthStatePath(), process.env.CODEX_OAUTH)) return undefined;
  try {
    const expires = (JSON.parse(process.env.CODEX_OAUTH) as { expires?: unknown }).expires;
    if (typeof expires === "number" && Number.isFinite(expires)) {
      return new Date(expires).toISOString();
    }
  } catch {}
  return undefined;
}

const CREDENTIAL_FAILURE =
  /status (401|403)|http (401|403)|\b(401|403) (unauthorized|forbidden)|invalid_grant|unauthorized|authentication failed|token (has )?expired|refresh token|could not be refreshed|log out and sign in/i;

function classifyFailure(
  message: string,
  tail: string,
  phase: "setup" | "run",
): HarnessFailureKind {
  if (phase === "setup") return "setup";
  if (message.includes("did not finish within")) return "timeout";
  if (CREDENTIAL_FAILURE.test(tail)) return "credential";
  return "task";
}

/**
 * The worker POSTs its cost row when the session process exits, which lands a
 * little after the task turns terminal. Poll briefly so a slow exit is not
 * reported as a missing record.
 */
async function readCost(api: ApiClient, provider: string, agentId: string): Promise<HarnessCost> {
  const timeoutMs = Number(process.env.E2E_COST_TIMEOUT_MS || 15_000);
  let rows: Record<string, unknown>[] = [];
  await pollUntil(
    async () => {
      const response = await api("GET", `/api/session-costs?agentId=${agentId}`);
      if (response.status !== 200) return false;
      const entries = asRecord(response.json).costs;
      rows = Array.isArray(entries) ? entries.map(asRecord) : [];
      return rows.length > 0;
    },
    timeoutMs,
    500,
  );
  const sum = (key: string) =>
    rows.reduce((total, row) => total + (typeof row[key] === "number" ? row[key] : 0), 0);
  const sources = [...new Set(rows.map((row) => String(row.costSource ?? "harness")))].sort();
  const cost: HarnessCost = {
    records: rows.length,
    totalUsd: sum("totalCostUsd"),
    inputTokens: sum("inputTokens"),
    outputTokens: sum("outputTokens"),
    cacheReadTokens: sum("cacheReadTokens"),
    cacheWriteTokens: sum("cacheWriteTokens"),
    costSource: sources.join(","),
  };
  const detail = cost.records ? ` (${usd(cost.totalUsd)}, ${cost.costSource})` : "";
  console.log(`INFO harness ${provider} cost records: ${cost.records}${detail}`);
  return cost;
}

// The worker's own HTTP and MCP traffic bypasses the client recorder. It does not count toward MVP coverage.
async function runHarnessAttempt(
  provider: string,
  api: ApiClient,
  baseUrl: string,
  apiKey: string,
  nonce: string,
  model: string,
  claudeTransport: ClaudeTransport,
): Promise<HarnessAttempt> {
  const started = Date.now();
  const stamp = `${Date.now()}-${provider}-${nonce}`;
  const logPath = `/tmp/e2e-harness-${provider}-${stamp}.log`;
  const homeDir = `/tmp/e2e-harness-home-${stamp}`;
  let child: HarnessChild | undefined;
  let writer: Bun.FileSink | undefined;
  let drains: Promise<unknown> | undefined;
  let phase: "setup" | "run" = "setup";
  let cost: HarnessCost | undefined;
  let result: HarnessAttempt;
  try {
    expect(
      [
        "claude",
        "codex",
        "pi",
        "opencode",
        "dsh",
        "cursor",
        "amp",
        "grok",
        "fx",
        "antigravity",
        "acp",
      ].includes(provider),
      `Unsupported harness provider: ${provider}`,
    );
    requireCredential(provider);
    const workspaceDir = await prepareHarnessHome(homeDir, provider);
    const register = await api("POST", "/api/agents", {
      body: {
        name: `e2e-harness-${provider}-${nonce}`,
        role: "worker",
        status: "online",
        harness_provider: provider,
      },
    });
    expectStatus(register, [201], `register ${provider} harness agent`);
    const agentId = asRecord(register.json).id;
    expect(typeof agentId === "string", `${provider} registration response has no id`);
    if (provider === "claude") {
      const config = await api("PUT", "/api/config", {
        body: {
          scope: "agent",
          scopeId: agentId,
          key: "CLAUDE_TRANSPORT",
          value: claudeTransport,
        },
      });
      expectStatus(config, [200], `set Claude transport ${claudeTransport}`);
    }
    const marker = `PONG-${nonce}`;
    // The session runs in a directory the worker user owns. In CI the checkout
    // belongs to root, and codex writes AGENTS.md into the session cwd.
    const create = await api("POST", "/api/tasks", {
      body: {
        task: `Reply with exactly the text ${marker} and nothing else. Do not use any tools.`,
        routingReason: "human_pinned",
        agentId,
        source: "api",
        dir: workspaceDir,
      },
    });
    expectStatus(create, [201], `create ${provider} harness task`);
    const taskId = asRecord(create.json).id;
    expect(typeof taskId === "string", `${provider} task response has no id`);

    writer = Bun.file(logPath).writer();
    child = Bun.spawn(workerCommand(homeDir), {
      cwd: repoRoot,
      env: workerEnv(provider, agentId, baseUrl, apiKey, model, homeDir),
      stdout: "pipe",
      stderr: "pipe",
    });
    activeChildren.add(child);
    drains = Promise.all([drain(child.stdout, writer), drain(child.stderr, writer)]);
    phase = "run";

    let task: Record<string, unknown> | undefined;
    const timeoutMs = Number(process.env.E2E_HARNESS_TIMEOUT_MS || 300_000);
    const terminal = await pollUntil(
      async () => {
        const response = await api("GET", `/api/tasks/${taskId}`);
        expectStatus(response, [200], `poll ${provider} task`);
        task = asRecord(response.json);
        return task.status === "completed" || task.status === "failed";
      },
      timeoutMs,
      1_000,
    );
    expect(terminal && task, `${provider} task did not finish within ${timeoutMs}ms`);
    // Read the cost before the assertions so a failed task still reports what it spent.
    cost = await readCost(api, provider, agentId);
    expect(
      task.status === "completed",
      `${provider} task finished with status ${String(task.status)}`,
    );
    const resultText = `${String(task.output ?? "")}\n${String(task.progress ?? "")}`.toLowerCase();
    let markerSeen = resultText.includes(marker.toLowerCase());
    if (!markerSeen) {
      // pi and opencode sometimes finish without the adapter capturing the final
      // assistant text, so the task output reads "no output captured". The
      // session log still holds what the model said. Accept that with a warning
      // so the capture gap stays visible without failing the leg.
      const logs = await api("GET", `/api/tasks/${taskId}/session-logs?limit=200`);
      if (logs.status === 200 && logs.text.toLowerCase().includes(marker.toLowerCase())) {
        console.log(
          `WARN harness ${provider}: ${marker} found in session logs but not in task output`,
        );
        markerSeen = true;
      }
    }
    expect(markerSeen, `${provider} task output and session logs do not contain ${marker}`);
    expect(
      typeof task.claudeSessionId === "string" && task.claudeSessionId.length > 0,
      `${provider} task has no session id`,
    );
    if (provider === "claude") {
      const providerMeta = asRecord(task.providerMeta);
      expect(
        providerMeta.transport === claudeTransport,
        `Claude task providerMeta.transport was ${String(providerMeta.transport)}, expected ${claudeTransport}`,
      );
      expect(cost.records > 0, "Claude task has no persisted cost record");
      expect(cost.inputTokens > 0, "Claude persisted cost has no input tokens");
      expect(cost.outputTokens > 0, "Claude persisted cost has no output tokens");
    }
    if (provider === "acp") {
      // ACP turn usage arrives only through the SDK's unstable schema types.
      expect(cost.records > 0, "acp task has no persisted cost record");
      expect(cost.inputTokens > 0, "acp persisted cost has no input tokens");
      expect(cost.outputTokens > 0, "acp persisted cost has no output tokens");
    }
    result = { status: "pass", durationMs: Date.now() - started, cost };
  } catch (error) {
    writer?.flush();
    // The tail and the message reach the job log, the step summary, the sticky
    // issue, and the artifact. Mask credentials before any of that.
    const secrets = knownSecrets([apiKey]);
    const tail = redactSecrets(await tailLog(logPath, 60), secrets);
    if (tail) console.error(`Last 60 lines of ${logPath}:\n${tail}`);
    const message = redactSecrets(errorMessage(error), secrets);
    result = {
      status: "fail",
      durationMs: Date.now() - started,
      error: message,
      failureKind: classifyFailure(message, tail, phase),
      cost,
      logTail: tail || undefined,
    };
  } finally {
    if (child) await stopChild(child);
    await drains?.catch(() => {});
    writer?.end();
  }
  // Only a CLI that ran can have rotated the token. A chain it rotated but we failed to keep
  // fails the attempt, or the next night would refresh from a spent token behind a green run.
  if (provider === "codex" && child) {
    const lost = await persistCodexAuthChain(
      codexAuthStatePath(),
      process.env.CODEX_OAUTH,
      `${homeDir}/.codex/auth.json`,
      () => codexStartingAuth(),
    );
    if (lost) {
      result = {
        ...result,
        status: "fail",
        error: result.error ? `${result.error}; ${lost}` : lost,
        failureKind: "auth-chain",
      };
    }
  }
  await Bun.$`rm -rf ${homeDir}`.quiet().catch(() => {});
  return result;
}

export async function runHarnessLeg(
  provider: string,
  api: ApiClient,
  baseUrl: string,
  apiKey: string,
  nonce: string,
  maxAttempts = 1,
): Promise<HarnessResult> {
  const started = Date.now();
  const model = modelFor(provider);
  const claudeTransport = provider === "claude" ? claudeTransportFromEnv() : "cli";
  const attempts: HarnessAttempt[] = [];
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const result = await runHarnessAttempt(
      provider,
      api,
      baseUrl,
      apiKey,
      `${nonce}-a${attempt}`,
      model,
      claudeTransport,
    );
    attempts.push(result);
    // A retry after a lost chain would refresh from a token the failed attempt already spent.
    if (result.status === "pass" || result.failureKind === "auth-chain") break;
    if (attempt < maxAttempts) {
      console.log(
        `WARN harness ${provider}: attempt ${attempt} of ${maxAttempts} failed, retrying`,
      );
    }
  }
  const last = attempts[attempts.length - 1]!;
  return {
    provider,
    transport: provider === "claude" ? claudeTransport : undefined,
    model,
    status: last.status,
    durationMs: Date.now() - started,
    error: last.error,
    failureKind: last.failureKind,
    attempts,
    cost: last.cost,
    totalCostUsd: attempts.reduce((total, attempt) => total + (attempt.cost?.totalUsd ?? 0), 0),
    credentialExpiresAt: provider === "codex" ? await codexCredentialExpiry() : undefined,
    logTail: last.logTail,
  };
}
