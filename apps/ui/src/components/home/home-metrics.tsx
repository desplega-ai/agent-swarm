/**
 * The Home metrics strip: the few numbers worth a glance, each a link to the
 * page behind it. Spend today (with what subscriptions saved today against API
 * prices), sessions today, cost per session over the week, what the swarm's
 * workflows and scripts saved in 30 days (left out until they saved
 * something), and the tasks that run now. Failures live in Needs you below,
 * tokens on Usage, plan use on Connect › AI providers. A tile whose page the
 * caller's role hides keeps its number and loses its link.
 */

import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { useSubscriptionPlans } from "@/api/hooks/use-api-keys";
import { useDashboardCosts, useUsageSummary } from "@/api/hooks/use-costs";
import { useFeatureGate } from "@/api/hooks/use-feature-gate";
import { useMetrics } from "@/api/hooks/use-metrics";
import { useHomeSavings } from "@/api/hooks/use-savings";
import { formatHours } from "@/components/savings/workflow-savings";
import { useMinuteClock } from "@/hooks/use-minute-clock";
import { useCanSeeHref } from "@/lib/command-palette/routes-context";
import { formatCost } from "@/lib/cost-format";
import { costPerSessionSeries, spendStats, usageDay } from "@/lib/home-metrics";
import { subscriptionSavings } from "@/lib/subscription-savings";
import { cn } from "@/lib/utils";

const DAY_MS = 24 * 60 * 60 * 1000;
const QUERY = { refetchInterval: 60_000, keepPreviousData: true } as const;

export function HomeMetrics({ className }: { className?: string }) {
  const { supported } = useFeatureGate("1.82.0");
  if (!supported) return null;
  return <HomeMetricsStrip className={className} />;
}

function HomeMetricsStrip({ className }: { className?: string }) {
  const now = useMinuteClock();
  const today = usageDay(now);
  const week = useUsageSummary({ startDate: usageDay(now - 7 * DAY_MS), groupBy: "day" }, QUERY);
  // `both` adds the per-credential rows that "Subscriptions saved" needs.
  const todaySummary = useUsageSummary({ startDate: today, groupBy: "both" }, QUERY);
  const { data: plans } = useSubscriptionPlans();
  const costs = useDashboardCosts();
  const metrics = useMetrics();
  const savings = useHomeSavings();

  const spend = spendStats(week.data?.daily ?? [], today);
  // The sidebar's "today" figure, so the two never disagree.
  const spendToday = costs.data?.costToday ?? spend.today;
  const perSession = costPerSessionSeries(week.data?.daily ?? [], today);
  // What subscription runs today would cost at API prices, minus a day of
  // their plans. Null until a subscription with a known plan ran today.
  const subs = todaySummary.data?.byCredential
    ? subscriptionSavings(
        todaySummary.data.byCredential,
        plans?.plans ?? [],
        Date.parse(`${today}T00:00:00Z`),
        now,
      )
    : null;
  const subsSaved = subs && subs.counted.length > 0 ? subs.saved : null;
  const totals = todaySummary.data?.totals;
  const weekTotals = week.data?.totals;
  const savedTotal = savings.summary.data?.valid ? savings.summary.data.total : null;
  // Loading keeps the tile, so the strip does not jump on a swarm that saves.
  const showSaved =
    !savings.summary.isError && (!savings.summary.data || (savedTotal?.savingUsd.p50 ?? 0) > 0);
  const running = metrics.data?.tasks.by_status.in_progress;

  return (
    <section
      aria-label="Key metrics"
      className={cn(
        // The gaps show the container colour as rules between tiles. A short last row fills up.
        "flex flex-wrap gap-px overflow-hidden rounded-xl border border-border bg-border-subtle shadow-sm",
        className,
      )}
    >
      <Metric
        label="Spend today"
        to="/usage"
        value={formatCost(spendToday, { placeholder: "$0" })}
        aside={spend.series.length > 1 ? <Sparkline values={spend.series} /> : null}
        detail={
          subsSaved !== null && subsSaved > 0 ? (
            <span className="text-status-success-strong">
              Subscriptions saved {formatCost(subsSaved, { placeholder: "$0" })}
            </span>
          ) : (
            "At API prices"
          )
        }
      />
      <Metric
        label="Sessions today"
        to="/sessions"
        value={totals ? totals.totalSessions.toLocaleString("en-US") : null}
      />
      <Metric
        label="Cost per session"
        to="/usage"
        value={totals ? formatCost(totals.avgCostPerSession, { placeholder: "$0" }) : null}
        aside={perSession.series.length > 1 ? <Sparkline values={perSession.series} /> : null}
        detail={
          weekTotals
            ? `7-day average ${formatCost(weekTotals.avgCostPerSession, { placeholder: "$0" })}`
            : null
        }
      />
      {showSaved ? (
        <Metric
          label="Saved in 30 days"
          to="/usage/savings"
          value={savedTotal ? formatCost(savedTotal.savingUsd.p50, { placeholder: "$0" }) : null}
          detail={savedTotal ? `${formatHours(savedTotal.hoursSaved.p50)} of agent time` : null}
        />
      ) : null}
      <Metric
        label="Tasks running"
        to="/tasks?status=in_progress"
        value={running === undefined ? null : running.toLocaleString("en-US")}
      />
    </section>
  );
}

function Metric({
  label,
  to,
  value,
  detail,
  aside,
}: {
  label: string;
  to: string;
  value: ReactNode | null;
  /** `null` while it loads: the line keeps its height. Left out when the tile has none. */
  detail?: ReactNode | null;
  aside?: ReactNode;
}) {
  const linked = useCanSeeHref()(to);
  const className =
    "flex min-w-0 grow basis-[calc(50%-1px)] flex-col gap-1 bg-card px-4 py-3 @3xl/home:basis-0";
  const body = (
    <>
      <span className="truncate text-xs font-medium text-muted-foreground">{label}</span>
      <span className="flex min-w-0 items-end justify-between gap-2">
        <span className="min-w-0 flex-1 truncate font-mono text-xl tabular-nums">
          {value ?? <span className="text-muted-foreground">–</span>}
        </span>
        {aside}
      </span>
      {detail === undefined ? null : (
        <span className="line-clamp-2 text-xs text-muted-foreground">{detail ?? " "}</span>
      )}
    </>
  );
  if (!linked) return <div className={className}>{body}</div>;
  return (
    <Link
      to={to}
      className={cn(
        className,
        "outline-none transition-colors hover:bg-accent focus-visible:bg-accent",
      )}
    >
      {body}
    </Link>
  );
}

/** A daily value as a small line; the last point (today) is marked. */
function Sparkline({ values }: { values: number[] }) {
  const width = 64;
  const height = 22;
  const max = Math.max(...values, 0.01);
  const step = width / (values.length - 1);
  const points = values.map((value, index) => [
    index * step,
    height - 2 - (value / max) * (height - 4),
  ]);
  const last = points[points.length - 1] ?? [0, 0];
  return (
    <svg
      aria-hidden="true"
      role="presentation"
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className="shrink-0 overflow-visible text-muted-foreground @3xl/home:@max-5xl/home:hidden"
    >
      <polyline
        points={points.map(([x, y]) => `${x},${y}`).join(" ")}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.5}
      />
      <rect x={last[0] - 2} y={last[1] - 2} width={4} height={4} className="fill-foreground" />
    </svg>
  );
}
