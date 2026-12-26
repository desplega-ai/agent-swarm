import type { ReactNode } from "react";
import type { UsageSummaryTotals } from "@/api/types";
import { StatPanel } from "@/components/ui/stat-panel";
import { cn, formatCompactNumber } from "@/lib/utils";
import { formatCount, formatUsd } from "./usage-format";

function KpiValue({ children }: { children: ReactNode }) {
  return <span className="font-mono text-xl tabular-nums">{children}</span>;
}

/** Spend, sessions, tokens, and (when the API sends it) attributed spend. */
export function UsageKpis({ totals }: { totals: UsageSummaryTotals }) {
  // Share of spend whose task carries a human requester, over the corrected
  // denominator (`attributableCostUsd` = total cost minus work that has no
  // human by construction: heartbeat, boot triage, scheduled runs, and their
  // self-maintenance follow-ups). Dividing by the total instead would deflate
  // the number with spend that could never have a requester.
  const attributedPct =
    totals.attributedCostUsd !== undefined &&
    totals.attributableCostUsd !== undefined &&
    totals.attributableCostUsd > 0
      ? (totals.attributedCostUsd / totals.attributableCostUsd) * 100
      : null;

  return (
    <div
      className={cn(
        "grid grid-cols-2 gap-3",
        attributedPct === null ? "@2xl:grid-cols-3" : "@2xl:grid-cols-4",
      )}
    >
      <StatPanel
        label="Spend"
        value={<KpiValue>{formatUsd(totals.totalCostUsd)}</KpiValue>}
        detail="At API prices"
      />
      <StatPanel
        label="Sessions"
        value={<KpiValue>{formatCount(totals.totalSessions)}</KpiValue>}
        detail={`${formatUsd(totals.avgCostPerSession)} per session`}
      />
      <StatPanel
        label="Tokens"
        value={
          <KpiValue>
            {formatCompactNumber(totals.totalInputTokens + totals.totalOutputTokens)}
          </KpiValue>
        }
        detail={`Plus ${formatCompactNumber(totals.totalCacheReadTokens)} read from cache`}
      />
      {attributedPct !== null ? (
        <StatPanel
          label="Attributed spend"
          value={<KpiValue>{`${attributedPct.toFixed(1)}%`}</KpiValue>}
          detail={`${formatUsd(totals.attributedCostUsd ?? 0)} of ${formatUsd(totals.attributableCostUsd ?? 0)}`}
          info={
            `The share of spend on tasks a known person asked for. ` +
            `${formatCompactNumber(totals.excludedTaskCount ?? 0)} heartbeat, startup and ` +
            `scheduled tasks are left out, because no person asks for them.`
          }
        />
      ) : null}
    </div>
  );
}
