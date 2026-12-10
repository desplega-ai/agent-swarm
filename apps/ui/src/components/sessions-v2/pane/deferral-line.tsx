import { ChevronDown, Clock, GitMerge, ListChecks } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import type { AgentTask } from "@/api/types";
import { useGitHubWebUrl } from "@/app/status-context";
import { AnimatedReveal } from "@/components/shared/animated-reveal";
import {
  deferralText,
  type EventWait,
  eventWaitOf,
  liveDeferralLabel,
  type ResolvedWait,
  resumedWaitLabel,
  resumedWaitsSummaryLabel,
  shownTry,
  type TurnPart,
} from "@/lib/session-turns";
import { githubOrigin } from "@/lib/swarm-links";
import { cn } from "@/lib/utils";
import { SwarmReply } from "./swarm-reply";

// Phones and touch screens: a 44 px row (UX review R9).
const ROW =
  "hover-linger -mx-1.5 flex w-fit max-w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 py-0.5 text-left text-xs text-muted-foreground transition-colors outline-none hover:bg-muted hover:text-foreground pointer-coarse:min-h-11";
const FOCUS = "focus-visible:ring-2 focus-visible:ring-ring/60";

/** A PR wait's icon: checks for CI, a merge for a merge; it pulses while the wait is live. */
function EventWaitIcon({ wait, live }: { wait: EventWait; live?: boolean }) {
  const Icon = wait.kind === "merged" ? GitMerge : ListChecks;
  return (
    <Icon
      aria-hidden
      data-slot="wait-event-icon"
      data-kind={wait.kind}
      className={cn(
        "size-3.5 shrink-0",
        live && "text-status-active-strong motion-safe:animate-pulse",
      )}
    />
  );
}

/** The PR a wait names, as a link inside its label, or undefined when its repo is unknown. */
function usePrLink(wait: EventWait | null): { text: string; href: string } | undefined {
  const web = useGitHubWebUrl();
  if (!wait?.repo) return undefined;
  return {
    text: `PR #${wait.number}`,
    href: `${githubOrigin(web)}/${wait.repo}/pull/${wait.number}`,
  };
}

/** A muted wait line that opens `children` below it. */
function WaitRow({
  label,
  icon,
  link,
  slot = "deferral-line",
  onToggle,
  children,
}: {
  label: string;
  icon?: ReactNode;
  /** Text inside `label` shown as a link; a click on it opens the link and leaves the line as is. */
  link?: { text: string; href: string };
  slot?: string;
  /** Called after a person opens or closes the line. */
  onToggle?: () => void;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const toggle = {
    type: "button" as const,
    "aria-expanded": open,
    "aria-controls": bodyId,
    onClick: () => {
      setOpen((value) => !value);
      onToggle?.();
    },
  };
  const at = link ? label.indexOf(link.text) : -1;
  const content = (text: ReactNode) => (
    <>
      {icon ?? <Clock aria-hidden className="size-3.5 shrink-0" />}
      <span className="min-w-0 truncate">{text}</span>
      <ChevronDown
        aria-hidden
        className={cn(
          "size-3 shrink-0 transition-transform duration-150 ease-snappy",
          !open && "-rotate-90",
        )}
      />
    </>
  );
  return (
    <div data-slot={slot} className="flex min-w-0 flex-col">
      {link && at >= 0 ? (
        // A link may not sit inside a button: the toggle covers the row and the link sits above it.
        <div className={cn(ROW, "relative")}>
          <button
            {...toggle}
            aria-label={label}
            className={cn("absolute inset-0 rounded-md outline-none", FOCUS)}
          />
          {content(
            <>
              <span aria-hidden>{label.slice(0, at)}</span>
              <a
                href={link.href}
                target="_blank"
                rel="noreferrer"
                data-slot="wait-pr-link"
                className={cn(
                  "relative z-10 rounded-sm underline decoration-dotted underline-offset-2 outline-none hover:decoration-solid",
                  FOCUS,
                )}
              >
                {link.text}
              </a>
              <span aria-hidden>{label.slice(at + link.text.length)}</span>
            </>,
          )}
        </div>
      ) : (
        <button {...toggle} className={cn(ROW, FOCUS)}>
          {content(label)}
        </button>
      )}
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
  const wait = eventWaitOf(task);
  const link = usePrLink(wait);
  return (
    <WaitRow
      label={liveDeferralLabel(task, now)}
      icon={
        wait ? (
          <EventWaitIcon wait={wait} live />
        ) : (
          <span
            aria-hidden
            data-slot="live-dot"
            className="size-2 shrink-0 rounded-full bg-status-active-solid motion-safe:animate-pulse"
          />
        )
      }
      link={link}
      onToggle={onToggle}
    >
      <div className="pt-1.5 pb-1">
        <SwarmReply task={task} earlier={earlier} waits={waits} />
      </div>
    </WaitRow>
  );
}

/** One resolved wait: "Waited 4m on Fast Coder (16:28 → 16:32)"; it opens the old deferral text. */
function ResumedWaitRow({
  wait,
  slot,
  onToggle,
}: {
  wait: ResolvedWait;
  slot: string;
  onToggle?: () => void;
}) {
  const event = eventWaitOf(wait.task);
  const link = usePrLink(event);
  return (
    <WaitRow
      label={resumedWaitLabel(wait)}
      icon={event ? <EventWaitIcon wait={event} /> : undefined}
      link={link}
      slot={slot}
      onToggle={onToggle}
    >
      <div className="pt-1.5 pb-1">
        <SwarmReply task={wait.task} />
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
    return <ResumedWaitRow wait={waits[0]} slot="resumed-wait" onToggle={onToggle} />;
  }
  return (
    <WaitRow label={resumedWaitsSummaryLabel(waits)} slot="resumed-wait" onToggle={onToggle}>
      <div className="flex min-w-0 flex-col gap-1 pt-1 pl-5">
        {waits.map((wait) => (
          <ResumedWaitRow
            key={wait.task.id}
            wait={wait}
            slot="resumed-wait-item"
            onToggle={onToggle}
          />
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
