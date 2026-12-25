/**
 * General-purpose structured-output LLM wrapper.
 *
 * Plan: thoughts/taras/plans/2026-05-10-fix-session-summarization-workers.md
 * → Phase 0 § "complete-structured.ts"
 *
 * Context-agnostic: callable from both worker subprocesses and the API
 * server. Resolves a credential per the precedence in `./credentials.ts`,
 * then either:
 *   - Calls pi-ai's `complete()` with a single typebox-defined tool and
 *     extracts the tool-call payload (provider/anthropic/openai/openai-codex
 *     paths), OR
 *   - Shells out to `claude -p` (CLAUDE_CODE_OAUTH_TOKEN fallback path).
 *
 * Worker-safe: uses fetch() only, no bun:sqlite import.
 */

import type { ToolCall } from "@earendil-works/pi-ai";
import { complete } from "@earendil-works/pi-ai/compat";
import { getBuiltinModel as getModel } from "@earendil-works/pi-ai/providers/all";
import type { TSchema } from "typebox";
import { z } from "zod";
import { selectCredential } from "../credentials.js";
import {
  DEFAULT_OPENROUTER_BASE_URL,
  getOpenRouterAttributionHeaders,
  getOpenRouterBaseUrl,
} from "../openrouter-base-url.js";
import { scrubSecrets } from "../secret-scrubber.js";
import { type ResolvedCredential, resolveCredential } from "./credentials.js";
import { internalProviderOrder, MEMORY_RATER_MODEL_ENV, parseModelStr } from "./models.js";

export interface CompleteStructuredOptions<TZod extends z.ZodTypeAny> {
  /** Zod schema used for output validation (final source of truth). */
  zodSchema: TZod;
  /** Typebox schema used as pi-ai `Tool.parameters` (provider-side validation). */
  toolSchema: TSchema;
  toolName: string;
  toolDescription: string;
  systemPrompt: string;
  userPrompt: string;
  /**
   * Optional context for codex-OAuth lookup. When omitted, only env vars are tried.
   * - Workers: pass `config.apiUrl` / `config.apiKey`.
   * - API server: pass `MCP_BASE_URL` / `API_KEY` (loopback).
   * - Skip entirely to disable codex OAuth probing.
   */
  apiUrl?: string;
  apiKey?: string;
  /**
   * Per-task resolved environment (`ProviderSessionConfig.env` /
   * `fetchResolvedEnv` output). Used for credential lookup AND the
   * `OPENROUTER_BASE_URL` gateway override — swarm_config-sourced values
   * never reach `process.env`, so callers with a session env must pass it.
   * Defaults to `process.env`.
   */
  env?: Record<string, string | undefined>;
  /** Default: 3. */
  retries?: number;
  signal?: AbortSignal;
  /** Optional diagnostic tag (e.g. `"session-summary:pi"`). */
  callerTag?: string;
  /** Calling harness; feeds `internalProviderOrder`. Defaults to `env.HARNESS_PROVIDER`. */
  harness?: string;
  // Test injection points:
  _resolveCredential?: typeof resolveCredential;
  _complete?: typeof complete;
  _spawnClaudeCli?: (
    prompt: string,
    model: string,
    signal?: AbortSignal,
    jsonSchema?: Record<string, unknown>,
  ) => Promise<string>;
  /**
   * Bypass `resolveCredential` entirely — opencode auth path (and tests)
   * pass an already-resolved credential.
   */
  _credentialOverride?: ResolvedCredential;
}

/**
 * Default 30s timeout for the `claude -p` shellout — matches the existing
 * pattern in `src/providers/pi-mono-extension.ts:328-351` (the call site
 * being retired in Phase 1).
 */
const CLAUDE_CLI_TIMEOUT_MS = 30_000;

/**
 * Tolerant JSON extractor for `claude -p` `result` strings. Claude sometimes
 * wraps JSON in ```json … ``` fences despite a "no code fences" prompt; this
 * peels off the fence so `JSON.parse` can handle it.
 */
function stripJsonFences(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/i);
  return fenced?.[1] ? fenced[1].trim() : trimmed;
}

function parseJsonText(raw: string): unknown | undefined {
  try {
    return JSON.parse(stripJsonFences(raw));
  } catch {
    return undefined;
  }
}

function errorMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err ?? "unknown error");
  return message.replace(/\s+/g, " ");
}

/** Exported for tests only — production callers go through `completeStructured`. */
export async function defaultSpawnClaudeCli(
  prompt: string,
  model: string,
  signal?: AbortSignal,
  jsonSchema?: Record<string, unknown>,
): Promise<string> {
  // SWARM_USE_CLAUDE_BRIDGE mirrors the main claude adapter's subscription-pool
  // routing. Otherwise CLAUDE_BINARY may be a single binary, an absolute path,
  // or a whitespace-separated command string.
  const useClaudeBridge = ["true", "1"].includes(
    (process.env.SWARM_USE_CLAUDE_BRIDGE ?? "").trim().toLowerCase(),
  );
  const claudeBinaryRaw = useClaudeBridge
    ? "claude-bridge"
    : (process.env.CLAUDE_BINARY ?? "claude").trim();
  const claudeBinaryArgv = (claudeBinaryRaw || "claude").split(/\s+/);
  // --strict-mcp-config with no --mcp-config disables project/user MCP servers
  // so untrusted transcript text cannot invoke swarm tools during summarization.
  const cmd = [
    ...claudeBinaryArgv,
    "-p",
    "--model",
    model,
    "--output-format",
    "json",
    "--strict-mcp-config",
  ];
  if (jsonSchema) {
    cmd.push("--json-schema", JSON.stringify(jsonSchema));
  }
  // The hook subprocess receives an empty CLAUDE_CODE_OAUTH_TOKEN (claude
  // CLI strips it from hooks). Restore it from the mirror set by
  // claude-adapter.ts so the inner `claude -p` invocation authenticates.
  const env: Record<string, string> = { ...(process.env as Record<string, string>) };
  if (!env.CLAUDE_CODE_OAUTH_TOKEN && env.AGENT_SWARM_CLAUDE_OAUTH_TOKEN) {
    env.CLAUDE_CODE_OAUTH_TOKEN = env.AGENT_SWARM_CLAUDE_OAUTH_TOKEN;
  }
  // API calls and restarted workers can inherit raw pools.
  for (const keyVar of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"]) {
    if (env[keyVar]) env[keyVar] = selectCredential(env[keyVar], undefined, keyVar).selected;
  }
  // Recursion guard: this shellout is itself a full claude session — on exit it
  // fires the same global Stop hook, whose session-summary path would spawn
  // another `claude -p`, recursively (each level holds a ~0.5-1GB node process;
  // observed OOM-wedging 8GB E2B worker sandboxes within ~90s, leaving 10+
  // near-identical summarizer transcripts in ~/.claude/projects). The hook's
  // `runStopHookSessionSummary` honors this flag — same convention as the
  // `claude -p` shellout in `src/be/memory/raters/llm-client.ts`.
  env.SKIP_SESSION_SUMMARY = "1";
  const proc = Bun.spawn({
    cmd,
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const timeout = setTimeout(() => {
    try {
      proc.kill();
    } catch {
      // ignore — process may have already exited
    }
  }, CLAUDE_CLI_TIMEOUT_MS);
  const abortHandler = () => {
    try {
      proc.kill();
    } catch {
      // ignore
    }
  };
  signal?.addEventListener("abort", abortHandler, { once: true });
  try {
    proc.stdin.write(prompt);
    await proc.stdin.end();
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) {
      console.error(`internal-ai: claude -p exited ${exitCode}; stderr=${stderr.slice(0, 500)}`);
    }
    // claude -p --output-format json envelope shape:
    //   { ..., result: "<text>", structured_output?: <validated-object> }
    // When --json-schema is passed, prefer `structured_output` (validated
    // by claude server-side). When it's absent, fall back to `result` — the
    // caller has also embedded the schema in the prompt so `result` should
    // be valid JSON; if it isn't, the caller's JSON.parse retry surfaces it.
    try {
      const envelope = JSON.parse(stdout) as { result?: string; structured_output?: unknown };
      if (jsonSchema && envelope.structured_output !== undefined) {
        return JSON.stringify(envelope.structured_output);
      }
      return envelope.result ?? stdout;
    } catch {
      return stdout;
    }
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abortHandler);
  }
}

/** Parsed output plus the model string that produced it. */
export interface CompleteStructuredResult<TData> {
  data: TData;
  /**
   * Model that served the call, as resolved from the credential
   * (`provider/model-id`, or the `claude -p` alias such as `haiku`). Lets
   * callers record which judge produced the output.
   */
  model: string;
}

/**
 * Extra pi-ai request options a credential kind needs, or `undefined` for the
 * providers that need none.
 *
 * Only Bedrock: it has no key to pass, so the one thing the adapter cannot
 * derive is the region, and the resolver established that (from `AWS_REGION` or
 * `AWS_DEFAULT_REGION`). It goes in as the documented `region` option rather
 * than an `env` override, because the catalog's model entries carry a
 * `us-east-1` base URL and an explicit region is what stops that default from
 * winning over the deployment's actual region. Credentials are deliberately
 * absent: the AWS SDK reads its own chain from `process.env`, and no AWS
 * variable is in the swarm-config allowlist, so there is nothing extra to
 * forward.
 */
function providerRequestOptions(cred: ResolvedCredential): Record<string, unknown> | undefined {
  return cred.kind === "amazon-bedrock" ? { region: cred.region } : undefined;
}

/**
 * Run a structured-output completion. Returns the parsed object on success,
 * `null` on auth-missing or exhausted retries (errors logged, never thrown).
 */
export async function completeStructured<TZod extends z.ZodTypeAny>(
  opts: CompleteStructuredOptions<TZod>,
): Promise<z.infer<TZod> | null> {
  const result = await completeStructuredWithModel(opts);
  return result ? result.data : null;
}

/**
 * Same as {@link completeStructured}, but also reports the model that served
 * the call. Use it when the output must be attributable (e.g. `llm` memory
 * ratings record their judge).
 */
export async function completeStructuredWithModel<TZod extends z.ZodTypeAny>(
  opts: CompleteStructuredOptions<TZod>,
): Promise<CompleteStructuredResult<z.infer<TZod>> | null> {
  const retries = opts.retries ?? 3;
  const callerTag = opts.callerTag ?? "<unset>";

  // 1. Resolve credential (or use override).
  let cred: ResolvedCredential | null;
  if (opts._credentialOverride) {
    cred = opts._credentialOverride;
  } else {
    const resolver = opts._resolveCredential ?? resolveCredential;
    const env = opts.env ?? process.env;
    cred = await resolver({
      env: env as NodeJS.ProcessEnv,
      apiUrl: opts.apiUrl,
      apiKey: opts.apiKey,
      callerTag: opts.callerTag,
      // `modelDefault` is the rater model, so `MEMORY_RATER_MODEL` picks the kind.
      kinds: internalProviderOrder(env, {
        pinnedModel: env[MEMORY_RATER_MODEL_ENV],
        harness: opts.harness,
      }),
    });
  }
  if (!cred) {
    // No auth — graceful no-op. Don't log noisily; callers may invoke this
    // routinely in environments without LLM credentials.
    return null;
  }

  // Always-on debug log — relied on by Manual E2E Scenario 5 + Phase 4 QA.
  console.log(`internal-ai: kind=${cred.kind} callerTag=${callerTag}`);

  // 2. Claude-CLI fallback path.
  if (cred.kind === "claude-cli") {
    const spawn = opts._spawnClaudeCli ?? defaultSpawnClaudeCli;
    // Belt-and-suspenders: pass the schema both as `--json-schema` (sets
    // `envelope.structured_output` when the model complies) AND inline in
    // the prompt (forces JSON-only `envelope.result` when it doesn't).
    // The CLI flag alone is unreliable — claude sometimes asks "where's
    // the schema?" if the prompt doesn't reference one.
    // The pinned Claude executable validates schemas with Draft 7.
    const jsonSchema = z.toJSONSchema(opts.zodSchema, { target: "draft-7" }) as Record<
      string,
      unknown
    >;
    const schemaStr = JSON.stringify(jsonSchema);
    const claudeUserPrompt = `${opts.userPrompt}\n\nRespond with ONLY a JSON object (no prose, no code fences) matching this schema:\n${schemaStr}`;
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < retries; attempt++) {
      try {
        const raw = await spawn(
          `${opts.systemPrompt}\n\n${claudeUserPrompt}`,
          cred.modelDefault,
          opts.signal,
          jsonSchema,
        );
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(stripJsonFences(raw));
        } catch (err) {
          lastErr = err;
          continue;
        }
        const validated = opts.zodSchema.safeParse(parsedJson);
        if (validated.success) {
          return { data: validated.data, model: cred.modelDefault };
        }
        lastErr = validated.error;
      } catch (err) {
        lastErr = err;
      }
    }
    console.error(
      scrubSecrets(
        `internal-ai: structured output failed after ${retries} retries (callerTag=${callerTag} kind=${cred.kind}): ${errorMessage(lastErr)}`,
      ),
    );
    return null;
  }

  // 3. pi-ai path (openrouter / anthropic / openai / openai-codex / fireworks /
  //    amazon-bedrock).
  const [provider, modelId] = parseModelStr(cred.modelDefault);
  let model: ReturnType<typeof getModel>;
  try {
    // The typed overload is too restrictive for our dynamic-string case; the
    // runtime tolerates any registered (provider, id) pair.
    model = getModel(provider as Parameters<typeof getModel>[0], modelId as never);
  } catch (err) {
    console.error(
      `internal-ai: getModel(${provider}, ${modelId}) threw (callerTag=${callerTag})`,
      err,
    );
    return null;
  }

  // Dynamic IDs can be absent even though the typed catalog overload is non-nullable.
  if (!model) {
    console.error(
      scrubSecrets(`internal-ai: unknown model ${provider}/${modelId} (callerTag=${callerTag})`),
    );
    return null;
  }

  // The builtin catalog hardcodes openrouter.ai; OPENROUTER_BASE_URL reroutes
  // through a gateway (pi-ai's stream path uses `model.baseUrl` verbatim).
  // Resolved from the caller's session env when provided — swarm_config
  // overlays don't reach `process.env`.
  const env = opts.env ?? process.env;
  const openRouterBaseUrl = getOpenRouterBaseUrl(env as NodeJS.ProcessEnv);
  if (provider === "openrouter" && openRouterBaseUrl !== DEFAULT_OPENROUTER_BASE_URL) {
    model = { ...model, baseUrl: openRouterBaseUrl };
  }
  // pi-ai merges `options.headers` over the provider defaults.
  const headers =
    provider === "openrouter" ? getOpenRouterAttributionHeaders(model.baseUrl, env) : {};

  const completeFn = opts._complete ?? complete;
  // Bedrock's adapter maps a `{type:"tool"}` choice to `toolChoice: {tool:{name}}`,
  // which is the same forcing the Anthropic adapter does. Without it the
  // Converse request carries no toolChoice and the model is free to answer in
  // prose, which costs a retry per call.
  const toolChoice =
    model.api === "anthropic-messages" || model.api === "bedrock-converse-stream"
      ? ({ type: "tool", name: opts.toolName } as const)
      : ("required" as const);
  // Bedrock is the one provider whose request config is not a key: the SDK
  // reads its credential chain from the environment, and the region the
  // resolver established has to travel with the request.
  const providerOptions = providerRequestOptions(cred);
  let userPrompt = opts.userPrompt;
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const msg = await completeFn(
        model,
        {
          systemPrompt: opts.systemPrompt,
          messages: [{ role: "user", content: userPrompt, timestamp: Date.now() }],
          tools: [
            {
              name: opts.toolName,
              description: opts.toolDescription,
              parameters: opts.toolSchema,
            },
          ],
        },
        // pi-ai's ProviderStreamOptions type only allows known providers;
        // we pass the validated apiKey through verbatim.
        {
          apiKey: "apiKey" in cred ? cred.apiKey : undefined,
          signal: opts.signal,
          toolChoice,
          headers,
          ...(providerOptions ?? {}),
        } as Parameters<typeof completeFn>[2],
      );

      const toolCall = msg.content.find(
        (c): c is ToolCall => c.type === "toolCall" && c.name === opts.toolName,
      );
      if (!toolCall) {
        const assistantText = msg.content
          .filter((content) => content.type === "text")
          .map((content) => content.text)
          .join("\n");
        if (assistantText) {
          const parsedText = parseJsonText(assistantText);
          if (parsedText !== undefined) {
            const validatedText = opts.zodSchema.safeParse(parsedText);
            if (validatedText.success) {
              return { data: validatedText.data, model: cred.modelDefault };
            }
          }
        }
        userPrompt = `${userPrompt}\n\nYou did not call the ${opts.toolName} tool. You MUST call it with the requested arguments.`;
        lastErr = new Error("no tool call in response");
        continue;
      }

      const validated = opts.zodSchema.safeParse(toolCall.arguments);
      if (validated.success) {
        return { data: validated.data, model: cred.modelDefault };
      }
      userPrompt = `${userPrompt}\n\nThe ${opts.toolName} arguments did not validate: ${validated.error.message}. Please retry with correct arguments.`;
      lastErr = validated.error;
    } catch (err) {
      lastErr = err;
    }
  }
  console.error(
    scrubSecrets(
      `internal-ai: structured output failed after ${retries} retries (callerTag=${callerTag} kind=${cred.kind}): ${errorMessage(lastErr)}`,
    ),
  );
  return null;
}
