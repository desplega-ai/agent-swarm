import { ChevronDown, Clock } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import type { AgentTask } from "@/api/types";
import { AnimatedReveal } from "@/components/shared/animated-reveal";
import {
  deferralText,
  liveDeferralLabel,
  type ResolvedWait,
  resumedWaitLabel,
  resumedWaitsSummaryLabel,
  shownTry,
  type TurnPart,
} from "@/lib/session-turns";
import { cn } from "@/lib/utils";
import { SwarmReply } from "./swarm-reply";

/** A muted wait line that opens `children` below it. */
function WaitRow({
  label,
  icon,
  slot = "deferral-line",
  onToggle,
  children,
}: {
  label: string;
  icon?: ReactNode;
  slot?: string;
  /** Called after a person opens or closes the line. */
  onToggle?: () => void;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  return (
    <div data-slot={slot} className="flex min-w-0 flex-col">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => {
          setOpen((value) => !value);
          onToggle?.();
        }}
        // Phones and touch screens: a 44 px row (UX review R9).
        className="hover-linger -mx-1.5 flex w-fit max-w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 py-0.5 text-left text-xs text-muted-foreground transition-colors outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 pointer-coarse:min-h-11"
      >
        {icon ?? <Clock aria-hidden className="size-3.5 shrink-0" />}
        <span className="min-w-0 truncate">{label}</span>
        <ChevronDown
          aria-hidden
          className={cn(
            "size-3 shrink-0 transition-transform duration-150 ease-snappy",
            !open && "-rotate-90",
          )}
        />
      </button>
      <div id={bodyId}>
        <AnimatedReveal open={open} speed="fast">
          {children}
        </AnimatedReveal>
      </div>
    </div>
  );
}

/**
 * A live deferral (no resumed child yet): one pulsing line,
 * "● Waiting on Fast Coder · ~12m left". A click opens the reply as usual:
 * its work and its full text.
 */
export function DeferralLine({
  task,
  earlier,
  waits,
  now,
  onToggle,
}: {
  task: AgentTask;
  earlier?: AgentTask[];
  waits?: ReactNode;
  now?: number;
  onToggle?: () => void;
}) {
  return (
    <WaitRow
      label={liveDeferralLabel(task, now)}
      icon={
        <span
          aria-hidden
          data-slot="live-dot"
          className="size-2 shrink-0 rounded-full bg-status-active-solid motion-safe:animate-pulse"
        />
      }
      onToggle={onToggle}
    >
      <div className="pt-1.5 pb-1">
        <SwarmReply task={task} earlier={earlier} waits={waits} />
      </div>
    </WaitRow>
  );
}

/**
 * Resolved wait(s) folded inside the next answer's "Worked for" step list:
 * one wait renders "Waited 4m on Fast Coder (16:28 → 16:32)", several collapse
 * to "Waited 3 times · 11m total". Clicking expands to the old deferral text.
 */
export function ResumedWaits({
  waits,
  onToggle,
}: {
  waits: readonly ResolvedWait[];
  onToggle?: () => void;
}) {
  if (waits.length === 0) return null;
  if (waits.length === 1) {
    return (
      <WaitRow label={resumedWaitLabel(waits[0])} slot="resumed-wait" onToggle={onToggle}>
        <div className="pt-1.5 pb-1">
          <SwarmReply task={waits[0].task} />
        </div>
      </WaitRow>
    );
  }
  return (
    <WaitRow label={resumedWaitsSummaryLabel(waits)} slot="resumed-wait" onToggle={onToggle}>
      <div className="flex min-w-0 flex-col gap-1 pt-1 pl-5">
        {waits.map((wait) => (
          <WaitRow
            key={wait.task.id}
            label={resumedWaitLabel(wait)}
            slot="resumed-wait-item"
            onToggle={onToggle}
          >
            <div className="pt-1.5 pb-1">
              <SwarmReply task={wait.task} />
            </div>
          </WaitRow>
        ))}
      </div>
    </WaitRow>
  );
}

/**
 * Two or more live waiting parts in a row as one line: "Waited 3 times (Lead,
 * Picateclas) · latest by 17:50". It opens one `DeferralLine` per wait.
 */
export function DeferralGroup({
  parts,
  now,
  onToggle,
}: {
  parts: TurnPart[];
  now?: number;
  onToggle?: () => void;
}) {
  const nowDate = now !== undefined ? new Date(now) : undefined;
  const texts = parts.map((part) => {
    const answer = shownTry(part.answer);
    return deferralText(answer.output, answer.deferredUntil, nowDate);
  });
  const names = [...new Set(texts.flatMap((text) => (text.who ? [text.who] : [])))];
  const latest = texts.at(-1)?.by;
  const label = `Waited ${parts.length} times${names.length ? ` (${names.join(", ")})` : ""}${
    latest ? ` · latest by ${latest}` : ""
  }`;
  return (
    <WaitRow label={label} onToggle={onToggle}>
      <div className="flex min-w-0 flex-col gap-1 pt-1 pl-5">
        {parts.map((part) => (
          <DeferralLine
            key={part.id}
            task={shownTry(part.answer)}
            earlier={part.answer.tries.slice(0, -1)}
            waits={
              part.waits?.length ? (
                <ResumedWaits waits={part.waits} onToggle={onToggle} />
              ) : undefined
            }
            now={now}
            onToggle={onToggle}
          />
        ))}
      </div>
    </WaitRow>
  );
}
