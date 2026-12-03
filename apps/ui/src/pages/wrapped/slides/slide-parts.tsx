import { motion, type TargetAndTransition, useReducedMotion } from "motion/react";
import { type ReactNode, type RefObject, useId, useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { SNAPPY, SWIFT } from "../parts";

/**
 * The start state of an entrance. Under reduced motion only the fade stays:
 * no scale, no slide.
 */
export function useEnter(): (from: TargetAndTransition) => TargetAndTransition {
  const reduced = useReducedMotion();
  return (from) => (reduced ? { opacity: 0 } : from);
}

/**
 * The height of a block that fills the room its slide leaves it (a `flex-1`
 * box), for a chart that takes its height as a number. Layout pixels, so a
 * stage scaled to fit the window reads the same. `fallback` holds until the
 * first measure, before paint.
 */
export function useFillHeight<T extends HTMLElement>(
  fallback: number,
): [RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [height, setHeight] = useState(fallback);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => setHeight(el.clientHeight);
    read();
    const observer = new ResizeObserver(read);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, height];
}

/**
 * A bar that grows from its left edge. `share` is 0 to 1 of the track.
 * Transform only: the width is set once, the scale animates.
 */
export function GrowBar({
  share,
  delay,
  className,
  trackClassName,
}: {
  share: number;
  /** Milliseconds. */
  delay: number;
  className?: string;
  trackClassName?: string;
}) {
  const enter = useEnter();
  return (
    <div className={cn("h-1.5 overflow-hidden rounded-full", trackClassName)}>
      <motion.div
        initial={enter({ scaleX: 0 })}
        animate={{ scaleX: 1, opacity: 1 }}
        transition={{ duration: 0.9, delay: delay / 1000, ease: SWIFT }}
        className={cn("h-full origin-left rounded-full", className)}
        style={{ width: `${Math.max(2, Math.min(1, share) * 100)}%` }}
      />
    </div>
  );
}

/**
 * Children of an SVG drawn from left to right: a clip rect that scales on X.
 * The draw-on look without animating a stroke (transform only).
 */
export function SvgWipe({
  width,
  height,
  delay,
  duration = 1.1,
  children,
}: {
  width: number;
  height: number;
  /** Milliseconds. */
  delay: number;
  /** Seconds. */
  duration?: number;
  children: ReactNode;
}) {
  const id = useId().replace(/:/g, "");
  const enter = useEnter();
  return (
    <>
      <defs>
        <clipPath id={`wipe-${id}`}>
          <motion.rect
            x={0}
            y={-20}
            width={width}
            height={height + 40}
            initial={enter({ scaleX: 0 })}
            animate={{ scaleX: 1, opacity: 1 }}
            transition={{ duration, delay: delay / 1000, ease: SWIFT }}
            style={{ originX: 0, originY: 0 }}
          />
        </clipPath>
      </defs>
      <g clipPath={`url(#wipe-${id})`}>{children}</g>
    </>
  );
}

/** An SVG group that pops in: scale from its own center plus a fade. */
export function SvgPop({
  delay,
  from = 0,
  children,
  className,
}: {
  /** Milliseconds. */
  delay: number;
  /** Start scale. */
  from?: number;
  children: ReactNode;
  className?: string;
}) {
  const enter = useEnter();
  return (
    <motion.g
      className={className}
      initial={enter({ opacity: 0, scale: from })}
      animate={{ opacity: 1, scale: 1 }}
      transition={{
        opacity: { duration: 0.3, delay: delay / 1000, ease: SNAPPY },
        scale: { duration: 0.6, delay: delay / 1000, ease: SWIFT },
      }}
      style={{ transformBox: "fill-box", originX: 0.5, originY: 0.5 }}
    >
      {children}
    </motion.g>
  );
}

/** `45 min`, `12 h`, `3 days`. */
export function fmtLength(hours: number): string {
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} min`;
  if (hours < 48)
    return `${hours < 10 ? hours.toFixed(1).replace(/\.0$/, "") : Math.round(hours)} h`;
  return `${Math.round(hours / 24)} days`;
}

const SOURCE_NAMES: Record<string, string> = {
  slack: "Slack",
  github: "GitHub",
  gitlab: "GitLab",
  "azure-devops": "Azure DevOps",
  bitbucket: "Bitbucket",
  agentmail: "email",
  schedule: "scheduled",
  workflow: "workflow",
  linear: "Linear",
  jira: "Jira",
  api: "API",
  mcp: "MCP",
  ui: "dashboard",
  chat: "chat",
  alert: "alert",
  system: "system",
  comb: "review",
};

/** `A Slack session`, `An email session`. */
export function sessionLabel(source: string | null): string {
  const name = source ? (SOURCE_NAMES[source] ?? source) : null;
  if (!name) return "A session";
  return `${/^[aeiou]/i.test(name) ? "An" : "A"} ${name} session`;
}

/** A compact fact: a mono value over a short label. Used in tight rows of 2 or 3. */
export function MiniStat({
  value,
  label,
  className,
}: {
  value: ReactNode;
  label: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("min-w-0", className)}>
      <div className="truncate font-mono text-[22px] font-bold leading-none tracking-[-0.04em] tabular-nums">
        {value}
      </div>
      <div className="mt-1.5 truncate text-[11px] leading-none text-muted-foreground">{label}</div>
    </div>
  );
}
