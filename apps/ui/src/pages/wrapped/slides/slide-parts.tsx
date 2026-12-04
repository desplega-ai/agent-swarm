import {
  BellRing,
  Braces,
  CalendarClock,
  Cog,
  LayoutDashboard,
  type LucideIcon,
  Mail,
  MessageCircle,
  Plug,
  ScanEye,
  Sparkles,
  Workflow,
} from "lucide-react";
import { motion, type TargetAndTransition, useReducedMotion } from "motion/react";
import { type ReactNode, type RefObject, useId, useLayoutEffect, useRef, useState } from "react";
import { BrandLogo } from "@/components/shared/brand-logo";
import type { LiveModelsCatalog } from "@/lib/agent-runtime-models";
import { modelDisplayName } from "@/lib/model-vendor";
import { cn } from "@/lib/utils";
import { Reveal, SNAPPY, SWIFT } from "../parts";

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

/** Task sources with a real brand mark in `public/integration-logos`. */
const SOURCE_LOGO: Record<string, string> = {
  slack: "/integration-logos/slack.svg",
  github: "/integration-logos/github.svg",
  gitlab: "/integration-logos/gitlab.svg",
  bitbucket: "/integration-logos/bitbucket.svg",
  "azure-devops": "/integration-logos/microsoft.svg",
  linear: "/integration-logos/linear.svg",
  jira: "/integration-logos/jira.svg",
};

/** Sources without a brand: a lucide glyph that says what they are. */
const SOURCE_GLYPH: Record<string, LucideIcon> = {
  agentmail: Mail,
  schedule: CalendarClock,
  workflow: Workflow,
  ui: LayoutDashboard,
  api: Braces,
  mcp: Plug,
  chat: MessageCircle,
  alert: BellRing,
  system: Cog,
  comb: ScanEye,
};

/**
 * The mark of a task source (`AgentTaskSourceSchema`): the brand logo when
 * one exists, else a glyph. Decorative: the row next to it names the thing.
 */
export function SourceMark({
  source,
  className,
}: {
  source: string | null | undefined;
  className?: string;
}) {
  const logo = source ? SOURCE_LOGO[source] : undefined;
  if (logo) return <BrandLogo src={logo} className={cn("size-4", className)} />;
  const Icon = (source && SOURCE_GLYPH[source]) || Sparkles;
  return <Icon aria-hidden="true" className={cn("size-4 shrink-0", className)} />;
}

/** A rounded square that holds a mark. `lit` is the amber first row. */
export function MarkTile({
  lit = false,
  size = 30,
  className,
  children,
}: {
  lit?: boolean;
  /** Px. */
  size?: number;
  className?: string;
  children: ReactNode;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "grid shrink-0 place-items-center",
        lit ? "bg-primary text-primary-foreground" : "bg-foreground/[0.07] text-foreground",
        className,
      )}
      style={{ width: size, height: size, borderRadius: Math.round(size * 0.29) }}
    >
      {children}
    </span>
  );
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

export interface FactChipItem {
  key: string;
  icon: ReactNode;
  value: ReactNode;
  label: string;
}

/** A row of up to two footer facts in bordered chips, like the cast slide. */
export function FactChips({
  items,
  delay,
  className,
}: {
  items: FactChipItem[];
  /** Milliseconds. */
  delay: number;
  className?: string;
}) {
  if (items.length === 0) return null;
  return (
    <div className={cn("mt-4 grid grid-cols-2 gap-2.5", className)}>
      {items.slice(0, 2).map((item, i) => (
        <Reveal
          key={item.key}
          delay={delay + i * 80}
          className={cn(
            "flex min-w-0 items-center gap-2.5 rounded-xl border bg-surface px-3 py-2.5",
            items.length === 1 && "col-span-2",
          )}
        >
          <span
            className="grid size-8 shrink-0 place-items-center rounded-[9px] bg-primary/15 text-primary"
            aria-hidden="true"
          >
            {item.icon}
          </span>
          <span className="min-w-0">
            <span className="block truncate font-mono text-[17px] font-bold leading-none tracking-[-0.03em] tabular-nums">
              {item.value}
            </span>
            <span className="mt-1 block truncate text-[11px] leading-none text-muted-foreground">
              {item.label}
            </span>
          </span>
        </Reveal>
      ))}
    </div>
  );
}

/** A small mono heading over a block of rows ("Longest sessions"). */
export function RowsHeading({ delay, children }: { delay: number; children: ReactNode }) {
  return (
    <Reveal
      delay={delay}
      className="mb-2.5 font-mono text-meta uppercase tracking-[0.14em] text-muted-foreground"
    >
      {children}
    </Reveal>
  );
}

/** Bare Claude aliases: the version behind them changed during the year. */
const CLAUDE_ALIASES = new Set(["opus", "sonnet", "haiku"]);

/**
 * A model's name for a slide. A bare alias ("opus") names no version, so it
 * reads "Claude Opus": the catalog would map it to today's model and repeat
 * a name that is already on the list.
 */
export function slideModelName(model: string, catalog?: LiveModelsCatalog): string {
  if (CLAUDE_ALIASES.has(model)) return `Claude ${model.charAt(0).toUpperCase()}${model.slice(1)}`;
  const label = modelDisplayName(model, catalog);
  // Without the live catalog, "claude-opus-5-5" humanizes to "Claude Opus 5 5".
  const version = /-(\d+)-(\d+)$/.exec(model);
  if (!version) return label;
  const [, major, minor] = version;
  return label.replace(new RegExp(`\\b${major} ${minor}$`), `${major}.${minor}`);
}
