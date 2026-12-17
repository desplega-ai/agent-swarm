import type { AgentTask } from "@/api/types";

/** A metadata key the UI knows: it gets its own labelled row. */
export interface KnownTaskMetadata {
  key: string;
  label: string;
  value: string;
  /** Shown under the value when the value did not take effect. */
  warning?: string;
}

type MetadataTask = Pick<AgentTask, "metadata" | "provider" | "providerMeta" | "claudeSessionId">;

type KnownReader = (value: unknown, task: MetadataTask) => Omit<KnownTaskMetadata, "key"> | null;

/**
 * One reader for each known key. A reader returns null for a value it cannot
 * show (a wrong type); the key then shows in the generic list.
 */
const KNOWN_READERS = new Map<string, KnownReader>([
  [
    "nativeAgent",
    (value, task) => {
      if (typeof value !== "string" || value === "") return null;
      // `providerMeta` belongs to the harness in `provider`. A task that moved
      // to another harness keeps the old meta, so only an OpenCode session
      // confirms an agent.
      const meta = task.provider === "opencode" ? task.providerMeta : undefined;
      const applied = meta && "nativeAgent" in meta ? meta.nativeAgent : undefined;
      // The worker writes `claudeSessionId` at session init, together with the
      // agent the harness confirmed. A harness without native agents confirms
      // none and runs its default persona. The warning holds for each case,
      // also for a confirmed agent that is not this one.
      const ignored = Boolean(task.claudeSessionId) && applied !== value;
      return {
        label: "Native agent",
        value,
        ...(ignored ? { warning: "Not applied. The session ran without this agent." } : {}),
      };
    },
  ],
]);

/**
 * Splits a task's caller-supplied `metadata` into the keys the UI knows and
 * the rest, in the caller's key order.
 */
export function parseTaskMetadata(task: MetadataTask): {
  known: KnownTaskMetadata[];
  rest: Array<[key: string, value: unknown]>;
} {
  const known: KnownTaskMetadata[] = [];
  const rest: Array<[string, unknown]> = [];
  for (const [key, value] of Object.entries(task.metadata ?? {})) {
    const row = KNOWN_READERS.get(key)?.(value, task);
    if (row) known.push({ key, ...row });
    else rest.push([key, value]);
  }
  return { known, rest };
}

/**
 * A metadata value as text: strings as they are, everything else as JSON. An
 * empty string shows as `""`, so its row is not blank.
 */
export function metadataValueText(value: unknown): string {
  return typeof value === "string" && value !== "" ? value : JSON.stringify(value, null, 2);
}
