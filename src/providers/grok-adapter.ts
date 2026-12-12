// Bun has no temp-dir or recursive-delete API; file reads and writes use Bun.file/Bun.write.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeGrokModel } from "@desplega/model-catalog";
import {
  getOpenRouterAttributionHeaders,
  getOpenRouterBaseUrl,
} from "../utils/openrouter-base-url";
import { registerVolatileSecret } from "../utils/secret-scrubber";
import { ACPAdapter } from "./acp-adapter";
import { grokTargetProfile, isGrokOpenRouterModel } from "./acp-targets";
import {
  deriveGrokKeySuffix,
  readGrokAuthJson,
  registerGrokCredentialSecrets,
  writeGrokAuthJson,
} from "./grok-oauth/auth-json";
import { hasGrokOAuthPoolSlots } from "./grok-oauth/env-keys";
import { loadGrokOAuth, persistGrokOAuthAfterSession } from "./grok-oauth/storage";
import type {
  CredStatus,
  ProviderAdapter,
  ProviderSession,
  ProviderSessionConfig,
  ProviderTraits,
} from "./types";

/**
 * The xAI Grok CLI (`@xai-official/grok`) on the swarm's ACP client:
 * `grok agent --no-leader stdio` is an ACP server, so spawn, swarm MCP
 * injection, permissions, event translation and cost all come from
 * {@link ACPAdapter}. This adapter adds the per-session `GROK_HOME`.
 *
 * Auth is `XAI_API_KEY` for xAI models, `OPENROUTER_API_KEY` for an
 * `openrouter/<id>` model (an OpenAI-compatible BYOK model), or a SuperGrok
 * OAuth slot (`grok_oauth_<n>`) whose `auth.json` the adapter materialises
 * into the per-session `GROK_HOME`.
 */
export function checkGrokCredentials(env: Record<string, string | undefined>): CredStatus {
  if (env.XAI_API_KEY?.trim() || env.OPENROUTER_API_KEY?.trim()) {
    return { ready: true, missing: [], satisfiedBy: "env" };
  }
  // Pool credentials stay out of env; the config loader records only their
  // count. The runner materialises auth.json per task from the pool.
  if (hasGrokOAuthPoolSlots(env)) {
    return {
      ready: true,
      missing: [],
      satisfiedBy: "side-effect-pending",
      hint: "Grok OAuth credential pool configured; runner will materialise auth.json per-task.",
    };
  }
  return {
    ready: false,
    missing: ["XAI_API_KEY", "OPENROUTER_API_KEY", "GROK_OAUTH"],
    hint: "Set XAI_API_KEY (console.x.ai), OPENROUTER_API_KEY (openrouter/<id> models), or run `agent-swarm grok-login` for SuperGrok OAuth.",
  };
}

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

  readonly traits: ProviderTraits = {
    hasMcp: true,
    hasToolSearch: false,
    // Claude skills compat stays on, so Grok lists ~/.claude/skills itself.
    nativeSkillDiscovery: true,
    hasLocalEnvironment: true,
    steerModes: [],
  };

  private readonly acp = new ACPAdapter({ providerName: "grok", target: grokTargetProfile });

  async createSession(sessionConfig: ProviderSessionConfig): Promise<ProviderSession> {
    // `xai/<id>` is the catalog's spelling of a bare xAI id; the CLI takes the bare one.
    const config = { ...sessionConfig, model: normalizeGrokModel(sessionConfig.model) };
    const env = { ...process.env, ...config.env };
    const customModel = grokOpenRouterModel(config.model, env);

    // A SuperGrok OAuth pool slot is used when no XAI_API_KEY is set for an
    // xAI model. The slot's auth.json is materialised into this session's
    // GROK_HOME; XAI_API_KEY is unset so no side model bills an API key.
    let oauthAuth = null as Awaited<ReturnType<typeof loadGrokOAuth>>;
    let oauthSlot: number | undefined;
    if (!customModel && !env.XAI_API_KEY?.trim() && config.grokSlot !== undefined) {
      oauthSlot = config.grokSlot;
      oauthAuth = await loadGrokOAuth(config.apiUrl, config.apiKey, oauthSlot);
      if (!oauthAuth) {
        throw new Error(
          `[auth-error] Grok OAuth slot ${oauthSlot} is no longer available in the config store`,
        );
      }
      const suffix = deriveGrokKeySuffix(oauthAuth, oauthSlot);
      if (config.grokKeySuffix && config.grokKeySuffix !== suffix) {
        throw new Error(
          `[auth-error] Grok OAuth slot ${oauthSlot} account changed before session start (expected ${config.grokKeySuffix}, found ${suffix})`,
        );
      }
      registerGrokCredentialSecrets(oauthAuth);
    }

    const keyName = customModel ? "OPENROUTER_API_KEY" : "XAI_API_KEY";
    const apiKey = env[keyName]?.trim();
    if (!oauthAuth && !apiKey) {
      throw new Error(
        customModel
          ? `grok requires OPENROUTER_API_KEY for ${customModel.id}`
          : "grok requires XAI_API_KEY or a grok_oauth pool slot",
      );
    }
    if (apiKey) registerVolatileSecret(apiKey, keyName);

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
      if (oauthAuth) await writeGrokAuthJson(grokHome, oauthAuth);

      const sessionEnv: Record<string, string> = { ...config.env, GROK_HOME: grokHome };
      if (oauthAuth) {
        // OAuth wins for this session: the CLI must read auth.json, not a key.
        delete sessionEnv.XAI_API_KEY;
      } else {
        sessionEnv[keyName] = apiKey!;
      }
      const session = await this.acp.createSession({ ...config, env: sessionEnv });
      const initialAuth = oauthAuth;
      void session
        .waitForCompletion()
        .then(async () => {
          if (oauthSlot === undefined || !initialAuth) return;
          const currentAuth = await readGrokAuthJson(grokHome);
          await persistGrokOAuthAfterSession(
            config.apiUrl,
            config.apiKey,
            oauthSlot,
            initialAuth,
            currentAuth,
          );
        })
        .catch((err) => {
          console.error(
            `[grok-oauth] Refresh write-back failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
          );
        })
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
