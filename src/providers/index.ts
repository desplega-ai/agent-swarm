export type {
  CostData,
  CredCheckOptions,
  CredStatus,
  ProviderAdapter,
  ProviderEvent,
  ProviderResult,
  ProviderSession,
  ProviderSessionConfig,
  ProviderTraits,
  TaskMetadataResolution,
} from "./types";

import type { ProviderAdapter } from "./types";

/**
 * Create a provider adapter for the given harness provider name.
 *
 * Adapter modules are loaded via dynamic `import()` so their transitive
 * dependencies (e.g. `@earendil-works/pi-coding-agent` for the pi adapter)
 * are NOT evaluated at binary startup. This prevents module-level side
 * effects in third-party SDKs from crashing subcommands that don't need
 * them (the codex-session-runner ENOENT at `/usr/local/bin/package.json`).
 */
export async function createProviderAdapter(provider: string): Promise<ProviderAdapter> {
  switch (provider) {
    case "claude": {
      const { ClaudeAdapter } = await import("./claude-adapter");
      return new ClaudeAdapter();
    }
    case "pi": {
      const { PiMonoAdapter } = await import("./pi-mono-adapter");
      return new PiMonoAdapter();
    }
    case "codex": {
      const { CodexAdapter } = await import("./codex-adapter");
      return new CodexAdapter();
    }
    case "claude-managed": {
      const { ClaudeManagedAdapter } = await import("./claude-managed-adapter");
      return new ClaudeManagedAdapter();
    }
    case "devin": {
      const { DevinAdapter } = await import("./devin-adapter");
      return new DevinAdapter();
    }
    case "opencode": {
      const { OpencodeAdapter } = await import("./opencode-adapter");
      // Capture the worker's own settings. The runner's task-resolved env never
      // selects an SDK configuration directory or changes its nesting limit.
      return new OpencodeAdapter({
        directory: process.env.OPENCODE_NATIVE_CONFIG_DIR,
        skills: process.env.OPENCODE_NATIVE_SKILLS_DIR,
        depth: process.env.OPENCODE_NATIVE_SUBAGENT_DEPTH,
      });
    }
    case "dsh": {
      const { DshAdapter } = await import("./dsh-adapter");
      return new DshAdapter();
    }
    case "amp": {
      const { AmpAdapter } = await import("./amp-adapter");
      return new AmpAdapter();
    }
    case "cursor": {
      const { CursorAdapter } = await import("./cursor-adapter");
      return new CursorAdapter();
    }
    case "grok": {
      const { GrokAdapter } = await import("./grok-adapter");
      return new GrokAdapter();
    }
    case "fx": {
      const { FxAdapter } = await import("./fx-adapter");
      return new FxAdapter();
    }
    case "vibe": {
      const { VibeAdapter } = await import("./vibe-adapter");
      return new VibeAdapter();
    }
    case "antigravity": {
      const { AntigravityAdapter } = await import("./antigravity-adapter");
      return new AntigravityAdapter();
    }
    case "acp": {
      const { ACPAdapter } = await import("./acp-adapter");
      return new ACPAdapter();
    }
    default:
      throw new Error(
        `Unknown HARNESS_PROVIDER: "${provider}". Supported: claude, pi, codex, devin, claude-managed, opencode, acp, dsh, cursor, amp, grok, fx, antigravity, vibe`,
      );
  }
}
