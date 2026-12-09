import type { LucideIcon } from "lucide-react";
import { type ReactNode, type RefObject, useLayoutEffect, useRef, useState } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { InfoTip } from "@/components/ui/info-tip";
import { cn } from "@/lib/utils";

// StatPanel — a Card-sized stat tile with an icon-bg, label, and value. The
// canonical pre-Phase-9 form lived in the old api-keys page (5 instances) where
// each summary card opens with:
//
//   <Card>
//     <CardContent className="p-3 flex items-center gap-3">
//       <div className="rounded-md bg-status-success/10 p-2">
//         <ShieldCheck className="h-4 w-4 text-status-success-strong" />
//       </div>
//       <div>
//         <p className="text-xs text-muted-foreground">{label}</p>
//         <p className="text-lg font-semibold text-status-success-strong">{value}</p>
//       </div>
//     </CardContent>
//   </Card>
//
// Distinct from `StatsBar` (compact horizontal strip used on the dashboard) —
// `StatPanel` is a Card-sized tile sized for grids of 2–5 columns.

export type StatPanelTone =
  | "neutral"
  | "success"
  | "active"
  | "error"
  | "warning"
  | "info"
  | "pending"
  | "paused";

interface ToneClasses {
  iconBg: string;
  iconText: string;
  valueText?: string;
}

const TONE_CLASSES: Record<StatPanelTone, ToneClasses> = {
  neutral: { iconBg: "bg-muted", iconText: "text-muted-foreground" },
  success: {
    iconBg: "bg-status-success/10",
    iconText: "text-status-success-strong",
    valueText: "text-status-success-strong",
  },
  active: {
    iconBg: "bg-status-active/10",
    iconText: "text-status-active-strong",
    valueText: "text-status-active-strong",
  },
  error: {
    iconBg: "bg-status-error/10",
    iconText: "text-status-error-strong",
    valueText: "text-status-error-strong",
  },
  warning: {
    iconBg: "bg-status-warning/10",
    iconText: "text-status-warning-strong",
    valueText: "text-status-warning-strong",
  },
  info: {
    iconBg: "bg-status-info/10",
    iconText: "text-status-info-strong",
    valueText: "text-status-info-strong",
  },
  pending: {
    iconBg: "bg-status-pending/10",
    iconText: "text-status-pending-strong",
    valueText: "text-status-pending-strong",
  },
  paused: {
    iconBg: "bg-status-paused/10",
    iconText: "text-status-paused-strong",
    valueText: "text-status-paused-strong",
  },
};

export interface StatPanelProps {
  /** Omit for a number-first tile (for example a KPI strip). */
  icon?: LucideIcon;
  label: ReactNode;
  value: ReactNode;
  /** A short line under the value (context for the number). */
  detail?: ReactNode;
  // One-sentence plain-language explanation, shown in a hoverable InfoTip
  // next to the label.
  info?: ReactNode;
  tone?: StatPanelTone;
  // When true, the numeric value is tinted with the tone color (matches the
  // api-keys "Available" / "Rate Limited" cards). When false (default), only
  // the icon picks up the tone — the value stays foreground for legibility.
  colorValue?: boolean;
  /** Full-width content under the tile's row (the json-render Metric sparkline). */
  footer?: ReactNode;
  /**
   * App tiles (json-render `Metric`): no Card padding and a smaller icon chip,
   * with room between label, value and detail; the caller keeps the detail to
   * one line.
   */
  compact?: boolean;
  className?: string;
}

export function StatPanel({
  icon: Icon,
  label,
  value,
  detail,
  info,
  tone = "neutral",
  colorValue = false,
  footer,
  compact = false,
  className,
}: StatPanelProps) {
  const t = TONE_CLASSES[tone];
  const tileRef = useRef<HTMLDivElement>(null);
  const narrow = useNarrow(tileRef, compact);
  const rowClass = cn("flex", compact ? "gap-2.5" : "gap-3", Icon ? "items-center" : "items-start");
  const padClass = compact ? "px-4 py-3.5" : Icon ? "p-3" : "p-4";
  return (
    // Number-first tiles (no icon) drop the Card's own vertical padding and
    // top-align: label, value, and detail read as one block, about 96px tall.
    // On a phone, a compact tile under 14rem (`data-narrow`, measured) drops the
    // icon chip for a small inline icon and wraps its label and detail. Measured,
    // not a CSS size container: containment zeroes intrinsic width, so a tile or
    // a Grid in a row Stack would collapse.
    <Card
      ref={tileRef}
      data-narrow={compact && narrow ? "" : undefined}
      className={cn((!Icon || compact) && "py-0", compact && "group/tile gap-0", className)}
    >
      <CardContent
        className={
          footer
            ? cn("flex flex-col", compact ? "gap-3" : "gap-2", padClass)
            : cn(rowClass, padClass)
        }
      >
        <StatPanelRow footer={footer} className={rowClass}>
          {Icon ? (
            <div
              className={cn(
                "rounded-md",
                compact ? "p-1.5 max-md:group-data-narrow/tile:hidden" : "p-2",
                t.iconBg,
              )}
            >
              <Icon className={cn("h-4 w-4", t.iconText)} />
            </div>
          ) : null}
          <div className={cn("min-w-0", compact && "flex flex-1 flex-col gap-1")}>
            <p
              className={cn(
                "flex items-center gap-1 text-xs text-muted-foreground",
                compact && "max-md:group-data-narrow/tile:items-start",
              )}
            >
              {Icon && compact ? (
                <Icon
                  aria-hidden
                  className={cn(
                    "mt-px hidden size-3.5 shrink-0 max-md:group-data-narrow/tile:block",
                    t.iconText,
                  )}
                />
              ) : null}
              <span
                className={cn(
                  "truncate",
                  compact && "max-md:group-data-narrow/tile:whitespace-normal",
                )}
              >
                {label}
              </span>
              {info ? <InfoTip content={info} /> : null}
            </p>
            <p
              className={cn(
                // App tiles: a word value ("active") at 18px reads as a heading, not a number.
                compact
                  ? "text-base leading-snug font-semibold tabular-nums"
                  : "text-lg font-semibold",
                colorValue && t.valueText ? t.valueText : null,
              )}
            >
              {value}
            </p>
            {detail ? <p className="min-w-0 text-xs text-muted-foreground">{detail}</p> : null}
          </div>
        </StatPanelRow>
        {footer}
      </CardContent>
    </Card>
  );
}

/** Without a footer the row IS the CardContent (markup unchanged); with one it nests above it. */
function StatPanelRow({
  footer,
  className,
  children,
}: {
  footer: ReactNode;
  className: string;
  children: ReactNode;
}) {
  return footer ? <div className={className}>{children}</div> : children;
}

/**
 * True while the element is under 14rem wide. Hiding the chip only narrows the
 * tile further, so the flag cannot flip back and forth.
 */
function useNarrow(ref: RefObject<HTMLElement | null>, enabled: boolean): boolean {
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!enabled || !el) return;
    const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    const measure = () => setNarrow(el.getBoundingClientRect().width < 14 * rem);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, enabled]);
  return narrow;
}
