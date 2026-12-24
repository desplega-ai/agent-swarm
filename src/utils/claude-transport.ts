import { basename } from "node:path";
import { deriveDefaultRoute, routeUnsetEnv } from "@desplega/model-routing";

export type ClaudeTransport = "cli" | "sdk";

/** Claude flags the SDK or the SDK session sets itself. */
const SDK_PROTOCOL_FLAGS = new Set([
  "-p",
  "--print",
  "--input-format",
  "--output-format",
  "--resume",
  "--continue",
  "-r",
  "-c",
  "--fork-session",
  "--resume-session-at",
  "--resume-drops-turn",
  "--session-id",
  "--mcp-config",
  "--strict-mcp-config",
  "--append-system-prompt",
  "--append-system-prompt-file",
]);

/** The first argument the SDK transport refuses, if any. */
export function findClaudeSdkProtocolFlag(args: readonly string[]): string | undefined {
  return args
    .map((arg) => (arg.startsWith("--") ? arg.split("=", 1)[0]! : arg))
    .find((flag) => SDK_PROTOCOL_FLAGS.has(flag));
}

function resolvedValue(
  env: Record<string, string | undefined>,
  fallbackEnv: Record<string, string | undefined>,
  key: string,
): string | undefined {
  return env[key]?.trim() || fallbackEnv[key]?.trim() || undefined;
}

/**
 * An explicit `CLAUDE_TRANSPORT` always wins. Unset means `sdk`, except on an
 * install the SDK transport cannot serve (`canUseClaudeSdk`), which stays on `cli`.
 */
export function resolveClaudeTransport(
  env: Record<string, string | undefined>,
  fallbackEnv: Record<string, string | undefined> = process.env,
  additionalArgs: readonly string[] = [],
): ClaudeTransport {
  const raw = resolvedValue(env, fallbackEnv, "CLAUDE_TRANSPORT");
  if (raw === "cli" || raw === "sdk") return raw;
  if (raw) throw new Error(`Invalid CLAUDE_TRANSPORT '${raw}'. Expected 'cli' or 'sdk'.`);
  return canUseClaudeSdk(env, fallbackEnv, additionalArgs) ? "sdk" : "cli";
}

/**
 * The transport a worker uses when no config row sets `CLAUDE_TRANSPORT`: its
 * container value, else the default. Undefined when the container value is
 * invalid. The worker reports it because only the worker sees its container env
 * and its Claude arguments.
 */
export function resolveClaudeTransportWithoutRow(
  env: Record<string, string | undefined>,
  additionalArgs: readonly string[] = [],
): ClaudeTransport | undefined {
  try {
    return resolveClaudeTransport(
      { ...withClaudeRouteEnv(env), CLAUDE_TRANSPORT: undefined },
      process.env,
      additionalArgs,
    );
  } catch {
    return undefined;
  }
}

/**
 * False for an effective bridge, a `CLAUDE_BINARY` not named `claude` (a wrapper
 * may not speak the SDK control protocol), and arguments the SDK sets itself.
 */
export function canUseClaudeSdk(
  env: Record<string, string | undefined>,
  fallbackEnv: Record<string, string | undefined> = process.env,
  additionalArgs: readonly string[] = [],
): boolean {
  if (isClaudeBridgeEffective(env, fallbackEnv)) return false;
  const [executable = "", ...prefixArgs] = (
    resolvedValue(env, fallbackEnv, "CLAUDE_BINARY") ?? "claude"
  ).split(/\s+/);
  return (
    basename(executable) === "claude" &&
    !findClaudeSdkProtocolFlag([...prefixArgs, ...additionalArgs])
  );
}

function enabled(raw: string | undefined): boolean {
  const value = raw?.trim().toLowerCase();
  return value === "true" || value === "1";
}

export function isClaudeBridgeEffective(
  env: Record<string, string | undefined>,
  fallbackEnv: Record<string, string | undefined> = process.env,
): boolean {
  const binary = resolvedValue(env, fallbackEnv, "CLAUDE_BINARY")?.toLowerCase() ?? "claude";
  const explicitBridgeBinary = binary.includes("claude-bridge") || binary.includes("shan" + "non");
  if (explicitBridgeBinary) return true;

  const bridgeRequested = enabled(resolvedValue(env, fallbackEnv, "SWARM_USE_CLAUDE_BRIDGE"));
  const oauthToken = (env.CLAUDE_CODE_OAUTH_TOKEN ?? fallbackEnv.CLAUDE_CODE_OAUTH_TOKEN)?.trim();
  return bridgeRequested && Boolean(oauthToken);
}

/**
 * `env` without the credentials its claude default route does not use. On a
 * gateway or cloud route this drops `CLAUDE_CODE_OAUTH_TOKEN`: Claude Code
 * 2.1.286 sends that token as `Authorization: Bearer` to ANTHROPIC_BASE_URL
 * whenever no gateway key outranks it, and claude-bridge authenticates from it.
 *
 * Dropped keys are blanked, not deleted, so the `?? process.env` fallbacks in
 * the binary/transport resolvers cannot bring them back. On routes that leave
 * api.anthropic.com they are blanked even when `env` lacks them. Claude Code
 * treats a blank token as unset (verified on 2.1.286).
 */
export function withClaudeRouteEnv(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const route = deriveDefaultRoute("claude", env);
  if (!route) return env;
  const firstParty = route.provider === "anthropic";
  const unset = routeUnsetEnv("claude", route).filter((key) =>
    firstParty ? env[key] : env[key] !== "",
  );
  if (unset.length === 0) return env;
  const next = { ...env };
  for (const key of unset) next[key] = "";
  return next;
}
