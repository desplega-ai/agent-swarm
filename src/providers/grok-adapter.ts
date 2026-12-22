// Bun has no temp-dir or recursive-delete API; file reads and writes use Bun.file/Bun.write.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grokModelNeedsPlan, grokRoute, PROVIDER_CREDENTIAL_VARS } from "../utils/credentials";
import {
  getOpenRouterAttributionHeaders,
  getOpenRouterBaseUrl,
} from "../utils/openrouter-base-url";
import { registerVolatileSecret } from "../utils/secret-scrubber";
import { ACPAdapter } from "./acp-adapter";
import { grokTargetProfile, isGrokOpenRouterModel } from "./acp-targets";
import { CursorAdapter } from "./cursor-adapter";
import type {
  CredStatus,
  ProviderAdapter,
  ProviderSession,
  ProviderSessionConfig,
  ProviderTraits,
} from "./types";

const GROK_KEY_VARS = PROVIDER_CREDENTIAL_VARS.grok ?? [];

/**
 * Grok on two routes, picked per session by `grokRoute`:
 *
 * - A Grok Build plan (`GROK_BUILD_API_KEY`) runs on `@cursor/sdk`, through
 *   {@link CursorAdapter}: Grok Build is the new name of Cursor.
 * - `XAI_API_KEY`, or `OPENROUTER_API_KEY` for an `openrouter/<id>` model
 *   (OpenAI-compatible BYOK), runs the xAI Grok CLI (`@xai-official/grok`) on
 *   the swarm's ACP client: `grok agent --no-leader stdio` is an ACP server,
 *   so spawn, swarm MCP injection, permissions, event translation and cost all
 *   come from {@link ACPAdapter}. This adapter adds the per-session `GROK_HOME`.
 */
export function checkGrokCredentials(env: Record<string, string | undefined>): CredStatus {
  return GROK_KEY_VARS.some((key) => env[key]?.trim())
    ? { ready: true, missing: [], satisfiedBy: "env" }
    : {
        ready: false,
        missing: [...GROK_KEY_VARS],
        hint: "Sign in with Grok Build under AI providers (GROK_BUILD_API_KEY), or set XAI_API_KEY (console.x.ai) or OPENROUTER_API_KEY (openrouter/<id> models) for grok.",
      };
}

/**
 * Non-secret flag: this worker's env holds a Grok Build key. The runner sets it
 * in process.env, because the prompt is built from the adapter traits before a
 * session has its env.
 */
export const GROK_PLAN_CONNECTED_ENV = "GROK_PLAN_CONNECTED";

/**
 * Claude Code plugins installed for the worker's own harness. Grok discovers
 * `~/.claude/plugins` and loads their MCP servers even with Claude MCP compat
 * off, so each one is listed in `[plugins].disabled`.
 */
export async function installedClaudePluginNames(home: string | undefined): Promise<string[]> {
  if (!home) return [];
  try {
    const parsed = (await Bun.file(
      join(home, ".claude", "plugins", "installed_plugins.json"),
    ).json()) as { plugins?: Record<string, unknown> };
    const ids = Object.keys(parsed.plugins ?? {});
    // Keys are `<plugin>@<marketplace>`; Grok matches on the plugin name.
    return [...new Set(ids.map((id) => id.split("@")[0] ?? "").filter(Boolean))];
  } catch {
    return [];
  }
}

/** An OpenAI-compatible model the session registers under `[model."<id>"]`. */
export interface GrokCustomModel {
  /** The swarm model string, which is also the id passed to `--model`. */
  id: string;
  /** The id sent to the endpoint. */
  model: string;
  baseUrl: string;
  /** Env var holding the endpoint's API key. */
  envKey: string;
  /** Sent verbatim on every request to the endpoint (`extra_headers`). */
  headers?: Record<string, string>;
}

/** `openrouter/<vendor>/<id>` -> a `[model."openrouter/<vendor>/<id>"]` block on OpenRouter. */
function grokOpenRouterModel(
  model: string,
  env: Record<string, string | undefined>,
): GrokCustomModel | null {
  const id = model.trim();
  if (!isGrokOpenRouterModel(id)) return null;
  const baseUrl = getOpenRouterBaseUrl(env);
  return {
    id,
    model: id.slice("openrouter/".length),
    baseUrl,
    envKey: "OPENROUTER_API_KEY",
    headers: getOpenRouterAttributionHeaders(baseUrl, env),
  };
}

/** `key = { "k" = "v", ... }`, or nothing for an empty map. JSON strings are valid TOML basic strings. */
function tomlInlineTable(key: string, entries: Record<string, string> | undefined): string[] {
  const pairs = Object.entries(entries ?? {});
  if (pairs.length === 0) return [];
  const body = pairs.map(([k, v]) => `${JSON.stringify(k)} = ${JSON.stringify(v)}`).join(", ");
  return [`${key} = { ${body} }`];
}

/** `$GROK_HOME/config.toml` for one swarm session. */
export function buildGrokConfigToml(
  disabledPlugins: readonly string[],
  customModel: GrokCustomModel | null = null,
): string {
  const list = disabledPlugins.map((name) => JSON.stringify(name)).join(", ");
  const modelBlock = customModel
    ? [
        "",
        `[model.${JSON.stringify(customModel.id)}]`,
        `model = ${JSON.stringify(customModel.model)}`,
        `base_url = ${JSON.stringify(customModel.baseUrl)}`,
        `env_key = ${JSON.stringify(customModel.envKey)}`,
        `api_backend = "chat_completions"`,
        ...tomlInlineTable("extra_headers", customModel.headers),
      ]
    : [];
  return [
    "[cli]",
    "auto_update = false",
    "",
    "[compat.codex]",
    "hooks = false",
    "skills = false",
    "",
    "[plugins]",
    `disabled = [${list}]`,
    ...modelBlock,
    "",
  ].join("\n");
}

/**
 * `$GROK_HOME/requirements.toml`: a policy pin that skips every hook outside
 * managed policy at dispatch (plugin hooks and the Claude/Cursor compat
 * files included), so the worker's own Claude hooks never fire inside Grok.
 * `grok inspect` reports it as "Hooks outside managed policy disabled".
 */
export const GROK_REQUIREMENTS_TOML = "allow_managed_hooks_only = true\n";

export class GrokAdapter implements ProviderAdapter {
  readonly name = "grok";

  private readonly plan = new CursorAdapter({ name: "grok", keyVar: "GROK_BUILD_API_KEY" });
  private readonly acp = new ACPAdapter({ providerName: "grok", target: grokTargetProfile });

  // A getter, like pi's: the runner reads the traits again for every task.
  get traits(): ProviderTraits {
    if (process.env[GROK_PLAN_CONNECTED_ENV]) return this.plan.traits;
    return {
      hasMcp: true,
      hasToolSearch: false,
      // Claude skills compat stays on, so Grok lists ~/.claude/skills itself.
      nativeSkillDiscovery: true,
      hasLocalEnvironment: true,
      steerModes: [],
    };
  }

  async createSession(sessionConfig: ProviderSessionConfig): Promise<ProviderSession> {
    const env = { ...process.env, ...sessionConfig.env };
    // `route.model` is a bare id: `xai/<id>` is only the catalog's spelling.
    const { keyVar: keyName, model } = grokRoute(sessionConfig.model, env);
    const config = { ...sessionConfig, model };
    if (keyName === "GROK_BUILD_API_KEY") return this.plan.createSession(config);
    if (grokModelNeedsPlan(model)) {
      throw new Error(`${model} needs a Grok Build plan: sign in under AI providers`);
    }
    const customModel = grokOpenRouterModel(model, env);
    const apiKey = env[keyName]?.trim();
    if (!apiKey) {
      throw new Error(
        customModel
          ? `grok requires OPENROUTER_API_KEY for ${customModel.id}`
          : env.GROK_BUILD_API_KEY?.trim()
            ? `grok requires XAI_API_KEY for ${model}: a Grok Build plan does not include it`
            : "grok requires XAI_API_KEY",
      );
    }
    registerVolatileSecret(apiKey, keyName);

    // A fresh GROK_HOME per session: no shared auth.json, sessions or leader
    // socket between tasks, and the config below applies to this run only.
    const grokHome = await mkdtemp(join(tmpdir(), "swarm-grok-"));
    try {
      await Bun.write(
        join(grokHome, "config.toml"),
        buildGrokConfigToml(await installedClaudePluginNames(env.HOME), customModel),
        { mode: 0o600 },
      );
      await Bun.write(join(grokHome, "requirements.toml"), GROK_REQUIREMENTS_TOML, {
        mode: 0o600,
      });
      const session = await this.acp.createSession({
        ...config,
        env: { ...config.env, [keyName]: apiKey, GROK_HOME: grokHome },
      });
      void session
        .waitForCompletion()
        .finally(() => rm(grokHome, { recursive: true, force: true }));
      return session;
    } catch (error) {
      await rm(grokHome, { recursive: true, force: true });
      throw error;
    }
  }

  async canResume(_sessionId: string): Promise<boolean> {
    return false;
  }

  formatCommand(commandName: string): string {
    return `/${commandName}`;
  }
}
