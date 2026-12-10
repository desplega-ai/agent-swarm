import { parseEnvFlag } from "../utils/env-flag";
import { getActiveSessions, getResolvedConfig } from "./db";

/** Opt-in config key (global or agent scope) for the rule below. */
export const PROMPT_CACHE_TTL_DYNAMIC_KEY = "CLAUDE_PROMPT_CACHE_TTL_DYNAMIC";

/** An explicit row for one of these keys beats the rule. */
const EXPLICIT_TTL_KEYS = ["CLAUDE_CODE_PROMPT_CACHE_TTL", "FORCE_PROMPT_CACHING_5M"];

/** A 5m cache entry is still warm when the agent made a call this recently. */
export const PROMPT_CACHE_WARM_WINDOW_MS = 4 * 60_000;

export const PROMPT_CACHE_TTL_REASONS = [
  "disabled",
  "explicit",
  "recent-activity",
  "live-session",
  "cold",
] as const;

export type PromptCacheTtlChoice = {
  /** null: the rule does not apply, the session keeps its configured TTL. */
  ttl: "5m" | "1h" | null;
  reason: (typeof PROMPT_CACHE_TTL_REASONS)[number];
};

/**
 * Main-thread prompt cache TTL for a Claude session that starts now.
 *
 * The cache matches on the exact prompt prefix, and each agent has its own
 * prefix, so the signal is per agent. Warm prefix (the agent had tool activity,
 * or another session of it produced output, in the last 4 minutes): 5m, the
 * cheaper write. Cold prefix: 1h, so the first call's rewrite of the shared
 * prefix serves the sessions of the next hour.
 */
export async function choosePromptCacheTtl(
  agent: { id: string; lastActivityAt?: string },
  taskId?: string,
  nowMs: number = Date.now(),
): Promise<PromptCacheTtlChoice> {
  const config = new Map((await getResolvedConfig(agent.id)).map((row) => [row.key, row.value]));
  if (!parseEnvFlag(config.get(PROMPT_CACHE_TTL_DYNAMIC_KEY), false)) {
    return { ttl: null, reason: "disabled" };
  }
  if (EXPLICIT_TTL_KEYS.some((key) => config.get(key))) return { ttl: null, reason: "explicit" };

  const warm = (at: string | undefined) =>
    at !== undefined && nowMs - Date.parse(at) <= PROMPT_CACHE_WARM_WINDOW_MS;
  if (warm(agent.lastActivityAt)) return { ttl: "5m", reason: "recent-activity" };
  const sessions = await getActiveSessions(agent.id);
  if (sessions.some((session) => session.taskId !== taskId && warm(session.lastHeartbeatAt))) {
    return { ttl: "5m", reason: "live-session" };
  }
  return { ttl: "1h", reason: "cold" };
}
