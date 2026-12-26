import { Bot, Braces, FileCode2, type LucideIcon, Workflow } from "lucide-react";
import type { ScriptRunJournalEntry } from "@/api/types";
import { formatDurationMs as formatMs } from "@/lib/format-duration-ms";

/**
 * Visual + semantic metadata for a journal step type, shared by the source-code
 * view (block highlights) and the timeline panel (rows + bars). Colors come from
 * the action-* semantic tokens (the same palette workflow nodes use).
 */
export interface StepTypeMeta {
  /** Short human label (for example "script"). */
  name: string;
  Icon: LucideIcon;
  /** Text accent — `text-action-script`. */
  accent: string;
  /** Solid fill of a duration bar: `bg-action-script`. */
  dot: string;
  /** Code-block background tint (subtle). */
  codeBg: string;
  /** Top/bottom edge border color — delineates one code block from the next. */
  edge: string;
}

const META: Record<string, StepTypeMeta> = {
  "swarm-script": {
    name: "script",
    Icon: FileCode2,
    accent: "text-action-script",
    dot: "bg-action-script",
    codeBg: "bg-action-script/10",
    edge: "border-action-script/50",
  },
  "agent-task": {
    name: "agent task",
    Icon: Bot,
    accent: "text-action-agent-task",
    dot: "bg-action-agent-task",
    codeBg: "bg-action-agent-task/10",
    edge: "border-action-agent-task/50",
  },
  "raw-llm": {
    name: "LLM call",
    Icon: Braces,
    accent: "text-action-raw-llm",
    dot: "bg-action-raw-llm",
    codeBg: "bg-action-raw-llm/10",
    edge: "border-action-raw-llm/50",
  },
};

export function stepTypeMeta(stepType: string): StepTypeMeta {
  return (
    META[stepType] ?? {
      name: stepType,
      Icon: Workflow,
      accent: "text-muted-foreground",
      dot: "bg-status-neutral",
      codeBg: "bg-action-default/10",
      edge: "border-action-default/50",
    }
  );
}

/**
 * Sub-second-aware duration label for the timeline. Delegates to the canonical
 * `@/lib/format-duration-ms` in `precise` mode — `formatElapsed`/`formatDuration`
 * floor to whole seconds (120ms → "0s"), but the timeline needs ms fidelity.
 */
export const formatDurationMs = (ms: number): string => formatMs(ms, { precise: true });

/** A journal entry laid out on the timeline: measured duration + cumulative offset. */
export interface TimelineStep {
  entry: ScriptRunJournalEntry;
  index: number;
  offsetMs: number;
  durationMs: number;
}

/**
 * Lay journal steps end-to-end by their measured wall-clock duration, producing a
 * cumulative offset per step (a sequential cascade). Step `startedAt`/`completedAt`
 * are only second-precise, so `durationMs` (sub-second, measured in-subprocess) is
 * the trustworthy timing signal — we reconstruct the waterfall from it.
 */
export function buildSteps(journal: ScriptRunJournalEntry[]) {
  let cursor = 0;
  let max = 0;
  const steps: TimelineStep[] = journal.map((entry, index) => {
    const durationMs = typeof entry.durationMs === "number" ? Math.max(0, entry.durationMs) : 0;
    const offsetMs = cursor;
    cursor += durationMs;
    if (durationMs > max) max = durationMs;
    return { entry, index, offsetMs, durationMs };
  });
  return { steps, totalMs: cursor, maxMs: max, hasTiming: cursor > 0 };
}
