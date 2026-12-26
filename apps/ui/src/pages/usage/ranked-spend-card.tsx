import { ChevronRight } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { formatCount, formatUsd } from "./usage-format";

const TOP_ROWS = 8;

export interface RankedSpendRow {
  key: string;
  name: string;
  /** Detail page for the row, when it has one. */
  href?: string;
  costUsd: number;
  /** Sessions (agents) or tasks (users). */
  count: number;
  /** Rendered muted (for example spend with no requester). */
  muted?: boolean;
}

// One line per row, so every cell shares a baseline. The share and average
// columns drop when the card is narrow (phones, two cards side by side on a
// small desktop), so the name keeps room.
const GRID =
  "grid grid-cols-[minmax(0,1fr)_4.25rem_3.5rem_0.875rem] items-center gap-x-3 px-1.5 @sm:grid-cols-[minmax(0,1fr)_2.75rem_4.25rem_3.5rem_3.75rem_0.875rem]";
const NUMBER = "text-right font-mono tabular-nums whitespace-nowrap";

function formatShare(share: number): string {
  return share > 0 && share < 0.1 ? "<0.1%" : `${share.toFixed(1)}%`;
}

/**
 * A ranked spend list: name, share of the listed total, cost, count, and the
 * average per unit. A row with a detail page is one link. Shows the top rows,
 * then a toggle for all.
 */
export function RankedSpendCard({
  title,
  nameLabel,
  rows,
  countLabel,
  valueLabel = "Cost",
  valueTone,
}: {
  title: string;
  /** Column header for the name, for example "Agent". */
  nameLabel: string;
  rows: RankedSpendRow[];
  /** Column header for `count`, for example "Sessions". */
  countLabel: string;
  /** Column header for `costUsd`. */
  valueLabel?: string;
  /** `success` shows the value in green (a saving, not a cost). */
  valueTone?: "success";
}) {
  const [expanded, setExpanded] = useState(false);
  const sorted = [...rows].sort((a, b) => b.costUsd - a.costUsd);
  const total = sorted.reduce((sum, row) => sum + row.costUsd, 0);
  const visible = expanded ? sorted : sorted.slice(0, TOP_ROWS);

  return (
    <Card className="min-w-0 gap-3 py-5">
      <CardHeader className="px-5">
        <CardTitle>{title}</CardTitle>
      </CardHeader>
      <CardContent className="@container px-5">
        <div
          className={cn(
            GRID,
            "whitespace-nowrap border-b border-border-subtle pb-2 text-xs text-muted-foreground",
          )}
        >
          <span>{nameLabel}</span>
          <span className="hidden text-right @sm:block">Share</span>
          <span className="text-right">{valueLabel}</span>
          <span className="text-right">{countLabel}</span>
          <span className="hidden text-right @sm:block">Average</span>
        </div>
        <ol className="divide-y divide-border-subtle">
          {visible.map((row) => {
            const share = total > 0 ? (row.costUsd / total) * 100 : 0;
            return (
              <li
                key={row.key}
                className={cn(
                  GRID,
                  "relative py-2 text-sm",
                  row.href && "transition-colors hover:bg-muted/50",
                )}
              >
                <span
                  title={row.name}
                  className={cn("truncate", row.muted ? "text-muted-foreground" : "font-medium")}
                >
                  {row.href ? (
                    <Link
                      to={row.href}
                      className="outline-none after:absolute after:inset-0 after:rounded-sm focus-visible:after:ring-2 focus-visible:after:ring-ring/60"
                    >
                      {row.name}
                    </Link>
                  ) : (
                    row.name
                  )}
                </span>
                <span className={cn(NUMBER, "hidden text-xs text-muted-foreground @sm:block")}>
                  {formatShare(share)}
                </span>
                <span
                  className={cn(NUMBER, valueTone === "success" && "text-status-success-strong")}
                >
                  {formatUsd(row.costUsd)}
                </span>
                <span className={cn(NUMBER, "text-muted-foreground")}>
                  {formatCount(row.count)}
                </span>
                <span className={cn(NUMBER, "hidden text-muted-foreground @sm:block")}>
                  {row.count > 0 ? formatUsd(row.costUsd / row.count) : "n/a"}
                </span>
                {row.href ? (
                  <ChevronRight aria-hidden className="size-3.5 text-muted-foreground" />
                ) : null}
              </li>
            );
          })}
        </ol>
        {sorted.length > TOP_ROWS ? (
          <Button
            variant="ghost"
            size="xs"
            className="mt-2 text-muted-foreground"
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? `Show top ${TOP_ROWS}` : `Show all ${sorted.length}`}
          </Button>
        ) : null}
      </CardContent>
    </Card>
  );
}
