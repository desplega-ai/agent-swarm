// SPIKE (ask-stop-resume), not production code.

/**
 * The off switch, `ASK_STOP_RESUME` (swarm_config, global or agent scope). Unset = on.
 * Off: the harness question tool is not offered and no question stops a task, so
 * agents use `request-human-input` as it works today.
 */
export function isAskStopResumeEnabled(env: Record<string, string | undefined> = process.env) {
  return !["false", "0", "off"].includes(env.ASK_STOP_RESUME?.trim().toLowerCase() ?? "");
}

/** Tag on a task that stopped to wait for one approval request. */
export const askStopTag = (requestId: string) => `ask:${requestId}`;
export const isStoppedToAsk = (tags: readonly string[] | undefined) =>
  !!tags?.some((tag) => tag.startsWith("ask:"));
