// Bun has no temp-dir, chmod or recursive-delete API; file reads and writes use Bun.file/Bun.write.
import { chmod, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerVolatileSecret } from "../utils/secret-scrubber";
import { ACPAdapter } from "./acp-adapter";
import { vibeTargetProfile } from "./acp-targets";
import type {
  CredStatus,
  ProviderAdapter,
  ProviderSession,
  ProviderSessionConfig,
  ProviderTraits,
} from "./types";
import { VibeSteeringInbox } from "./vibe-steering";

/**
 * Mistral Vibe (`vibe-acp`) on the swarm's ACP client, built like the grok
 * harness: spawn, swarm MCP injection, permissions and events come from
 * {@link ACPAdapter}. This adapter adds the per-session `VIBE_HOME` and live
 * steering through Vibe's hooks (see `vibe-steering.ts`).
 *
 * Auth is one pooled `MISTRAL_API_KEY` (`VIBE_AUTH_MECHANISM=api_key`), so a
 * vibe task never receives a key from another provider's pool.
 */
export function checkVibeCredentials(env: Record<string, string | undefined>): CredStatus {
  return env.MISTRAL_API_KEY?.trim()
    ? { ready: true, missing: [], satisfiedBy: "env" }
    : {
        ready: false,
        missing: ["MISTRAL_API_KEY"],
        hint: "Set MISTRAL_API_KEY (a Vibe CLI key from chat.mistral.ai/code/extensions) for vibe.",
      };
}

/**
 * `$VIBE_HOME/config.toml` for one swarm session: no update check, no Mistral
 * connectors (the swarm's MCP servers are the session's tools), no telemetry
 * or Sentry crash reports, and the worker's Claude skills. Without the explicit
 * `false`, a remote Vibe rollout can move the session to its target runtime,
 * whose transcript steering cannot read: every steer would count as undelivered.
 */
export function buildVibeConfigToml(home: string | undefined): string {
  const lines = [
    "enable_update_checks = false",
    "enable_connectors = false",
    "enable_telemetry = false",
    "experimental_target_runtime = false",
  ];
  if (home) lines.push(`skill_paths = [${JSON.stringify(join(home, ".claude", "skills"))}]`);
  return `${lines.join("\n")}\n`;
}

/** Walks by hand because Bun's `readdir({ recursive: true })` follows symlinks. */
async function makeDirsWritable(dir: string): Promise<void> {
  await chmod(dir, 0o700);
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) await makeDirsWritable(join(dir, entry.name));
  }
}

/**
 * Removes a session's `VIBE_HOME`. `vibe-acp` unpacks its built-in plugin into
 * mode-0500 directories there, which a plain `rm` cannot empty. Never rejects:
 * an unhandled rejection exits the worker before it stores the task's outcome.
 */
async function removeVibeHome(vibeHome: string): Promise<void> {
  try {
    await makeDirsWritable(vibeHome);
    await rm(vibeHome, { recursive: true, force: true });
  } catch (err) {
    console.warn(`\x1b[33m[vibe]\x1b[0m VIBE_HOME cleanup failed: ${err}`);
  }
}

export class VibeAdapter implements ProviderAdapter {
  readonly name = "vibe";

  readonly traits: ProviderTraits = {
    hasMcp: true,
    hasToolSearch: false,
    // `skill_paths` points Vibe at ~/.claude/skills.
    nativeSkillDiscovery: true,
    hasLocalEnvironment: true,
    steerModes: ["steer"],
  };

  async createSession(config: ProviderSessionConfig): Promise<ProviderSession> {
    const env = { ...process.env, ...config.env };
    const apiKey = env.MISTRAL_API_KEY?.trim();
    if (!apiKey) throw new Error("vibe requires MISTRAL_API_KEY");
    registerVolatileSecret(apiKey, "MISTRAL_API_KEY");

    // A fresh VIBE_HOME per session: no stored sign-in, sessions or trust
    // database shared between tasks. `vibe-acp` advertises no ACP
    // `systemPrompt`, so the swarm prompt goes in the user-level AGENTS.md,
    // which Vibe appends to its own prompt (up to 1 MiB).
    const vibeHome = await mkdtemp(join(tmpdir(), "swarm-vibe-"));
    let inbox: VibeSteeringInbox | undefined;
    try {
      await Bun.write(join(vibeHome, "config.toml"), buildVibeConfigToml(env.HOME), {
        mode: 0o600,
      });
      if (config.systemPrompt?.trim()) {
        await Bun.write(join(vibeHome, "AGENTS.md"), config.systemPrompt, { mode: 0o600 });
      }
      inbox = await VibeSteeringInbox.install(vibeHome, env);
      const acp = new ACPAdapter({
        providerName: "vibe",
        target: { ...vibeTargetProfile, steer: inbox.steer },
      });
      const session = await acp.createSession({
        ...config,
        env: { ...config.env, MISTRAL_API_KEY: apiKey, VIBE_HOME: vibeHome },
      });
      void session.waitForCompletion().finally(() => {
        inbox?.close();
        return removeVibeHome(vibeHome);
      });
      return session;
    } catch (error) {
      inbox?.close();
      await removeVibeHome(vibeHome);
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
