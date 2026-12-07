import { animate, motion, useReducedMotion } from "motion/react";
import { type ReactNode, useEffect, useLayoutEffect, useRef } from "react";
import { cn } from "@/lib/utils";

/** `--ease-snappy` and `--ease-swift` from globals.css, for motion. */
export const SNAPPY = [0.2, 0, 0, 1] as const;
export const SWIFT = [0.32, 0.72, 0, 1] as const;

/**
 * A block that rises into place when its slide opens. `delay` is in
 * milliseconds, like the mockup. Under reduced motion `MotionConfig` drops
 * the rise and keeps the fade.
 */
export function Reveal({
  delay = 0,
  className,
  children,
}: {
  delay?: number;
  className?: string;
  children: ReactNode;
}) {
  const d = delay / 1000;
  return (
    <motion.div
      initial={{ opacity: 0, y: 16 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{
        opacity: { duration: 0.52, delay: d, ease: SNAPPY },
        y: { duration: 0.7, delay: d, ease: SWIFT },
      }}
      className={className}
    >
      {children}
    </motion.div>
  );
}

/**
 * A number that counts up from zero when its slide opens. Screen readers get
 * the final value at once; the moving digits are hidden from them. Reduced
 * motion shows the final value. `onStart` fires when the count starts.
 */
export function CountUp({
  value,
  decimals = 0,
  prefix = "",
  suffix = "",
  pad = 0,
  delay = 200,
  onStart,
}: {
  value: number;
  decimals?: number;
  prefix?: string;
  suffix?: string;
  /** Left-pad with zeros to this many digits (`09`). */
  pad?: number;
  /** Milliseconds. */
  delay?: number;
  onStart?: () => void;
}) {
  const reduced = useReducedMotion();
  const ref = useRef<HTMLSpanElement>(null);
  const onStartRef = useRef(onStart);
  onStartRef.current = onStart;
  const format = (v: number) => {
    const text = v.toLocaleString("en-US", {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    });
    return `${prefix}${pad ? text.padStart(pad, "0") : text}${suffix}`;
  };
  const formatRef = useRef(format);
  formatRef.current = format;

  // Before paint, so the final value never flashes before the count starts.
  useLayoutEffect(() => {
    if (reduced || !ref.current) return;
    ref.current.textContent = formatRef.current(0);
  }, [reduced]);

  useEffect(() => {
    const el = ref.current;
    if (reduced || !el) return;
    const start = window.setTimeout(() => onStartRef.current?.(), delay);
    const controls = animate(0, value, {
      duration: 1.3,
      delay: delay / 1000,
      ease: [0.25, 1, 0.5, 1],
      onUpdate: (v) => {
        el.textContent = formatRef.current(decimals ? v : Math.round(v));
      },
    });
    return () => {
      window.clearTimeout(start);
      controls.stop();
    };
  }, [value, decimals, delay, reduced]);

  return (
    <>
      <span className="sr-only">{format(value)}</span>
      <span ref={ref} aria-hidden="true">
        {format(value)}
      </span>
    </>
  );
}

/** The mono label at the top of a slide: an amber index, a title, a rule. */
export function Kicker({
  index,
  title,
  aside,
  delay = 80,
  className,
}: {
  index?: string;
  title?: string;
  aside?: string;
  delay?: number;
  className?: string;
}) {
  return (
    <Reveal
      delay={delay}
      className={cn(
        "flex items-center gap-2.5 font-mono text-meta uppercase tracking-[0.14em] text-muted-foreground",
        className,
      )}
    >
      {index ? <span className="text-primary">{index}</span> : null}
      {title ? <span>{title}</span> : null}
      <span className="h-px flex-1 bg-border-subtle" />
      {aside ? <span>{aside}</span> : null}
    </Reveal>
  );
}

/** A big mono headline number. */
export function BigNumber({
  size,
  className,
  children,
}: {
  /** Font size in px: the slides size each headline to its digits. */
  size: number;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "whitespace-nowrap font-mono font-bold leading-[0.92] tracking-[-0.05em] tabular-nums text-foreground",
        className,
      )}
      style={{ fontSize: size }}
    >
      {children}
    </div>
  );
}

/** The caption under a headline. */
export function Caption({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <p
      className={cn(
        "text-balance text-[22px] font-medium leading-[1.22] tracking-[-0.015em] text-foreground",
        className,
      )}
    >
      {children}
    </p>
  );
}

/** A mono value with a label under it. */
export function Stat({
  value,
  label,
  className,
  valueClassName,
}: {
  value: ReactNode;
  label: ReactNode;
  className?: string;
  valueClassName?: string;
}) {
  return (
    <div className={className}>
      <div
        className={cn(
          "font-mono font-bold tracking-[-0.03em] tabular-nums text-foreground",
          valueClassName,
        )}
      >
        {value}
      </div>
      <div className="mt-1 text-xs leading-snug text-muted-foreground">{label}</div>
    </div>
  );
}

const MONTH_LETTERS = ["J", "F", "M", "A", "M", "J", "J", "A", "S", "O", "N", "D"];

/**
 * Twelve month bars that grow from the floor, the busiest one amber. Months
 * after `lastMonth` are faint: the year is not over yet.
 */
export function MonthBars({
  values,
  lastMonth = 11,
  height,
  delay = 280,
  labelEnds = false,
}: {
  values: number[];
  lastMonth?: number;
  height: number;
  delay?: number;
  /** Print the first month's value and the peak above their bars. */
  labelEnds?: boolean;
}) {
  const max = Math.max(1, ...values);
  const peak = values.indexOf(Math.max(...values));
  const first = values.findIndex((v) => v > 0);
  return (
    <div aria-hidden="true">
      <div className="flex items-end gap-[7px]" style={{ height }}>
        {values.map((v, i) => {
          const pct = Math.max(1.6, (v / max) * 100);
          const label = labelEnds && (i === peak || i === first) && v > 0;
          return (
            <div key={i} className="relative flex h-full flex-1 flex-col justify-end">
              {label ? (
                <span
                  className={cn(
                    "absolute left-1/2 -translate-x-1/2 whitespace-nowrap font-mono text-meta",
                    i === peak ? "font-bold text-primary" : "text-muted-foreground",
                  )}
                  style={{ bottom: `calc(${pct}% + 6px)` }}
                >
                  {v.toLocaleString("en-US")}
                </span>
              ) : null}
              <motion.div
                initial={{ scaleY: 0 }}
                animate={{ scaleY: 1 }}
                transition={{ duration: 0.9, delay: (delay + i * 55) / 1000, ease: SWIFT }}
                className={cn(
                  "min-h-[3px] origin-bottom rounded-t-[4px] rounded-b-[2px]",
                  i === peak ? "bg-primary" : "bg-foreground/15",
                  i > lastMonth && "bg-foreground/5",
                )}
                style={{ height: `${pct}%` }}
              />
            </div>
          );
        })}
      </div>
      <div className="mt-2 flex gap-[7px]">
        {MONTH_LETTERS.map((m, i) => (
          <span
            key={i}
            className={cn(
              "flex-1 text-center font-mono text-meta",
              i === peak ? "text-primary" : "text-muted-foreground",
            )}
          >
            {m}
          </span>
        ))}
      </div>
    </div>
  );
}

/** An amber-outlined award chip ("Workhorse"). */
export function Award({ children }: { children: ReactNode }) {
  return (
    <span className="inline-block rounded-[5px] border border-primary/45 px-1.5 py-[3px] font-mono text-[9.5px] font-bold uppercase leading-none tracking-[0.08em] text-primary">
      {children}
    </span>
  );
}
