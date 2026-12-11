import type { RateLimitWindowTelemetry } from "./error-tracker";

/** `agy usage --json` window names with a known length. Others keep no duration. */
const WINDOW_MINS: Record<string, number> = { "5h": 300, weekly: 10080 };

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Normalize `agy usage --json` into quota windows keyed `antigravity:<bucket id>`.
 * The group name becomes the label, so each model group reads as its own bar.
 * Invalid buckets are skipped; undefined when none is usable.
 */
export function normalizeAntigravityUsage(
  value: unknown,
  observedAt: string,
): RateLimitWindowTelemetry | undefined {
  const groups = record(value)?.groups;
  if (!Array.isArray(groups) || !Number.isFinite(Date.parse(observedAt))) return;
  const windows: RateLimitWindowTelemetry = {};
  for (const group of groups) {
    const name = record(group)?.name;
    const buckets = record(group)?.buckets;
    if (!Array.isArray(buckets)) continue;
    for (const raw of buckets) {
      const bucket = record(raw);
      const id = bucket?.id;
      const remaining = bucket?.remaining_fraction;
      if (
        typeof id !== "string" ||
        !id ||
        id.length > 128 ||
        typeof remaining !== "number" ||
        !Number.isFinite(remaining) ||
        remaining < 0 ||
        remaining > 1
      )
        continue;
      const durationMins =
        typeof bucket.window === "string" ? WINDOW_MINS[bucket.window] : undefined;
      const resetMs =
        typeof bucket.reset_time === "string" ? Date.parse(bucket.reset_time) : Number.NaN;
      windows[`antigravity:${id}`] = {
        status: remaining <= 0 ? "rejected" : "allowed",
        utilization: 1 - remaining,
        lastSeenAt: observedAt,
        source: "antigravity",
        limitId: id,
        ...(typeof name === "string" && name && name.length <= 256 ? { label: name } : {}),
        ...(durationMins ? { durationMins } : {}),
        ...(Number.isFinite(resetMs) && resetMs > 0
          ? { resetsAt: Math.floor(resetMs / 1000) }
          : {}),
      };
    }
  }
  return Object.keys(windows).length ? windows : undefined;
}
