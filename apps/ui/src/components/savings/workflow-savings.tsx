import { PiggyBank } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import {
  useJobSavings,
  useJobSavingsDaily,
  useWorkflowSavingsComponents,
} from "@/api/hooks/use-savings";
import type {
  SavingsComponent,
  SavingsJobRow,
  SavingsJobsResponse,
  SavingsTarget,
  SavingsTier,
  SavingsTotals,
} from "@/api/types";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { InfoTip } from "@/components/ui/info-tip";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Skeleton } from "@/components/ui/skeleton";
import { StatPanel } from "@/components/ui/stat-panel";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { readStringParam, useUrlSearchState } from "@/hooks/use-url-search-state";
import { cn } from "@/lib/utils";
import { formatCount, formatUsd } from "@/pages/usage/usage-format";
import { SavingsDailyChart } from "./savings-daily-chart";

export const TIER_MODEL: Record<SavingsTier, string> = {
  smol: "haiku 5.5",
  regular: "sonnet 5.5",
  smart: "opus 5.5",
  ultra: "fable 5.1",
};

export function formatHours(hours: number): string {
  return Math.abs(hours) >= 10 ? `${formatCount(Math.round(hours))}h` : `${hours.toFixed(1)}h`;
}

export function calibrationNote(
  data: Pick<SavingsJobsResponse, "calibratedAt" | "calibrationSource" | "tier">,
): string {
  const day = new Date(`${data.calibratedAt}T00:00:00Z`).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
  const source =
    data.calibrationSource === "deployment" ? "this swarm's own sessions" : "default session data";
  return `Priced for agents on ${TIER_MODEL[data.tier]} (${data.tier}), from ${source} of ${day}.`;
}

const isScript = (row: SavingsJobRow) => row.kind !== "workflow";

/** What a run of a script row is priced as. */
function scriptPricing(row: SavingsJobRow): string {
  return row.kind === "script-scheduled"
    ? "a separate agent task"
    : "extra turns of the calling agent";
}

/**
 * The 30-day saved amount next to the workflow or script name. Shows nothing
 * while loading, on error, or when there is no valid saving; a click opens
 * the Savings tab.
 */
export function SavingsHeaderAmount({
  target,
  onOpen,
}: {
  target: SavingsTarget;
  onOpen: () => void;
}) {
  const { data } = useJobSavings(target);
  const row = data?.valid ? data.rows[0] : undefined;
  if (!data || !row) return null;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          onClick={onOpen}
          data-slot="button"
          className="inline-flex items-center gap-1.5 rounded-md border border-status-success/30 bg-status-success/5 px-2 py-0.5 text-xs transition-colors hover:bg-status-success/10 active:scale-[0.97] motion-reduce:active:scale-100"
        >
          <PiggyBank className="size-3.5 text-status-success-strong" />
          <span className="font-mono font-semibold tabular-nums text-status-success-strong">
            {formatUsd(row.savingUsd.p50)}
          </span>
          <span className="text-muted-foreground">saved in {data.window.days} days</span>
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom" align="start" className="max-w-xs whitespace-normal">
        Likely {formatUsd(row.savingUsd.p10)} to {formatUsd(row.savingUsd.p90)}.{" "}
        {isScript(row) ? `Each run is priced as ${scriptPricing(row)}. ` : ""}
        {calibrationNote(data)} Click for details.
      </TooltipContent>
    </Tooltip>
  );
}

export function DetailRow({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 border-b border-border/60 py-1.5 last:border-0">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="font-mono tabular-nums">{children}</dd>
    </div>
  );
}

function SavingsKpis({ row, note, days }: { row: SavingsJobRow; note: string; days: number }) {
  return (
    <div
      className={cn("grid grid-cols-1 gap-3 sm:grid-cols-2", !isScript(row) && "xl:grid-cols-4")}
    >
      <StatPanel
        label={`Saved in ${days} days`}
        value={<span className="font-mono tabular-nums">{formatUsd(row.savingUsd.p50)}</span>}
        detail={`Likely ${formatUsd(row.savingUsd.p10)} to ${formatUsd(row.savingUsd.p90)}`}
        info={`What these runs would have cost as agent tasks, minus what they cost. ${note}`}
      />
      <StatPanel
        label="Agent hours saved"
        value={<span className="font-mono tabular-nums">{formatHours(row.hoursSaved.p50)}</span>}
        detail={`Likely ${formatHours(row.hoursSaved.p10)} to ${formatHours(row.hoursSaved.p90)}`}
        info={
          isScript(row)
            ? "The hours an agent would have worked to do the same."
            : "The hours an agent would have worked to do the same, minus the time the runs took."
        }
      />
      <StatPanel
        label="Runs counted"
        value={
          <span className="font-mono tabular-nums">
            {formatCount(row.substitutedRuns)} of {formatCount(row.runs)}
          </span>
        }
        detail={row.capApplied ? "Limited to 24 a day" : undefined}
        info={
          isScript(row)
            ? "Runs an agent would have had to do. At most 24 a day count, unless they created an agent task. API runs count only when they created one."
            : "Runs an agent would have had to do. Skipped and cancelled runs do not count. Scheduled runs count at most 24 a day, unless they started an agent task or a workflow."
        }
      />
      {isScript(row) ? null : (
        <StatPanel
          label="Recorded cost"
          value={<span className="font-mono tabular-nums">{formatUsd(row.measuredUsd)}</span>}
          info="The cost of all runs: the agent tasks they started, the reviews and the LLM calls."
        />
      )}
    </div>
  );
}

function WorkflowMethod() {
  return (
    <>
      <p>
        Each counted run is priced as an agent session that does the same work, plus a review by the
        lead. The more operations a run has, the longer that session. Agent tasks the workflow
        started count at their cost on both sides.
      </p>
      <p>
        The saving is that price minus the cost of the counted runs. Their cost is an estimate: the
        cost of all runs, scaled to the counted share. LLM calls with no recorded cost are estimated
        from their tokens.
      </p>
    </>
  );
}

function ScriptMethod({ row }: { row: SavingsJobRow }) {
  return (
    <>
      <p>
        {row.kind === "script-scheduled"
          ? "A schedule runs this script, so each counted run is priced as a separate agent task with a review by the lead. The more operations a run has, the longer that task."
          : "Agents call this script, so each counted run is priced as the extra turns the agent would need to do the same operations itself."}
      </p>
      <p>
        Scripts record no LLM cost, so a run counts as $0. LLM calls made inside the script are not
        included. A global script and an agent script with the same name share one saving.
      </p>
    </>
  );
}

type SavingsScope = "own" | "components";
/** The search param that holds the scope; left out for "own". */
const SCOPE_PARAM = "savings";

const LINK_LABEL: Record<SavingsComponent["linkKind"], string> = {
  "sub-workflow": "Sub-workflow",
  "step-workflow": "Started by a script step",
  "step-script": "Called by a script step",
  "step-task": "Created by a script step",
  "descendant-task": "Below its agent tasks",
};

const formatRuns = (runs: number) =>
  Number.isInteger(runs) ? formatCount(runs) : `≈${formatCount(Math.round(runs))}`;

function ComponentsKpis({
  own,
  totals,
  note,
  days,
}: {
  own: SavingsJobRow;
  totals: SavingsTotals;
  note: string;
  days: number;
}) {
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
      <StatPanel
        label={`Saved in ${days} days`}
        value={<span className="font-mono tabular-nums">{formatUsd(totals.savingUsd.p50)}</span>}
        detail={`Likely ${formatUsd(totals.savingUsd.p10)} to ${formatUsd(totals.savingUsd.p90)}`}
        info={`This workflow's runs plus the workflow and script runs they started. Those count on their own pages too, so do not add this up with them. ${note}`}
      />
      <StatPanel
        label="Agent hours saved"
        value={<span className="font-mono tabular-nums">{formatHours(totals.hoursSaved.p50)}</span>}
        detail={`Likely ${formatHours(totals.hoursSaved.p10)} to ${formatHours(totals.hoursSaved.p90)}`}
      />
      <StatPanel
        label="Saved by its own runs"
        value={<span className="font-mono tabular-nums">{formatUsd(own.savingUsd.p50)}</span>}
      />
    </div>
  );
}

function ComponentsCard({ components }: { components: SavingsComponent[] }) {
  return (
    <Card className="gap-2 py-4">
      <CardHeader className="px-5">
        <CardTitle>Components</CardTitle>
      </CardHeader>
      <CardContent className="px-5">
        {components.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            These runs started no other workflow, script or task.
          </p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Component</TableHead>
                <TableHead>How it ran</TableHead>
                <TableHead className="text-right">Runs</TableHead>
                <TableHead className="text-right">Saved</TableHead>
                <TableHead className="text-right">Cost</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {components.map((c) => (
                <TableRow key={`${c.kind}:${c.workflowId ?? c.scriptName ?? c.linkKind}`}>
                  <TableCell className="font-medium">
                    <span style={{ paddingLeft: `${(c.depth - 1) * 12}px` }}>
                      {c.workflowId ? (
                        <Link to={`/workflows/${c.workflowId}`} className="hover:underline">
                          {c.name}
                        </Link>
                      ) : (
                        c.name
                      )}
                    </span>
                    {c.kind === "script" ? (
                      <span className="ml-1.5 text-xs text-muted-foreground">script</span>
                    ) : null}
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {LINK_LABEL[c.linkKind]}
                  </TableCell>
                  <TableCell className="text-right font-mono tabular-nums">
                    {formatRuns(c.runs)}
                  </TableCell>
                  <TableCell className="text-right font-mono tabular-nums">
                    {c.inOwnRow ? (
                      <span className="font-sans text-xs text-muted-foreground">
                        In its own runs
                      </span>
                    ) : (
                      formatUsd(c.savingUsd.p50)
                    )}
                  </TableCell>
                  <TableCell className="text-right font-mono tabular-nums">
                    {formatUsd(c.actualUsd)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * The Savings tab: KPIs, the daily chart, the details and the method note
 * for the workflow's or script's last 30 days. A workflow can switch to "With
 * components": its runs plus the runs below them; the header stays own runs.
 */
export function SavingsTab({ target }: { target: SavingsTarget }) {
  const { data, isLoading, isError } = useJobSavings(target);
  const row = data?.valid ? data.rows[0] : undefined;
  const daily = useJobSavingsDaily(target, !!row);
  const { searchParams, setParam } = useUrlSearchState();
  const workflowId = "workflowId" in target ? target.workflowId : undefined;
  const scope: SavingsScope =
    workflowId && readStringParam(searchParams, SCOPE_PARAM) === "components"
      ? "components"
      : "own";
  const tree = useWorkflowSavingsComponents(
    workflowId ?? "",
    !!workflowId && !!row && scope === "components",
  );
  if (isLoading) return <Skeleton className="h-64 w-full" />;
  if (isError || !data) {
    return (
      <p className="text-sm text-muted-foreground">
        Could not load the savings. Reload the page to try again.
      </p>
    );
  }
  const days = data.window.days;
  if (!row) {
    return (
      <Card className="py-8">
        <CardContent className="flex flex-col items-center gap-2 text-center">
          <PiggyBank className="size-6 text-muted-foreground" />
          <p className="text-sm font-medium">No savings yet</p>
          <p className="max-w-md text-xs text-muted-foreground">
            {data.reason === "not-computed"
              ? `The savings of the last ${days} days are still being computed. They update every hour.`
              : `This ${"scriptName" in target ? "script" : "workflow"} has no runs in the last ${days} days.`}
          </p>
        </CardContent>
      </Card>
    );
  }
  const note = calibrationNote(data);
  const withComponents = scope === "components" ? tree.data?.withComponents : undefined;
  const components = tree.data?.components ?? [];
  return (
    <div className="flex flex-col gap-4 overflow-y-auto pb-4">
      {workflowId ? (
        <SegmentedControl
          aria-label="Savings scope"
          size="sm"
          className="self-start"
          value={scope}
          onValueChange={(next) => setParam(SCOPE_PARAM, next, { defaultValue: "own" })}
          options={[
            {
              value: "own",
              label: "Own runs",
              tooltip: "This workflow's runs and the agent tasks they started.",
            },
            {
              value: "components",
              label: "With components",
              tooltip: "Plus the workflows and scripts these runs started.",
            },
          ]}
        />
      ) : null}
      {scope === "components" && workflowId ? (
        tree.isLoading ? (
          <Skeleton className="h-28 w-full" />
        ) : withComponents ? (
          <ComponentsKpis own={row} totals={withComponents} note={note} days={days} />
        ) : (
          <p className="text-sm text-muted-foreground">
            Could not load the components. Reload the page to try again.
          </p>
        )
      ) : (
        <SavingsKpis row={row} note={note} days={days} />
      )}
      {scope === "components" && withComponents ? <ComponentsCard components={components} /> : null}
      {daily.isLoading ? (
        <Skeleton className="h-64 w-full" />
      ) : daily.data?.valid ? (
        <SavingsDailyChart points={daily.data.points} capApplied={row.capApplied} />
      ) : null}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card className="gap-2 py-4">
          <CardHeader className="px-5">
            <CardTitle>Details</CardTitle>
          </CardHeader>
          <CardContent className="px-5">
            <dl className="text-sm">
              {row.effectRuns > 0 ? (
                <DetailRow
                  label={
                    <span className="inline-flex items-center gap-1">
                      Runs with an effect
                      <InfoTip content="Runs that started an agent task or a workflow. They count even above 24 a day." />
                    </span>
                  }
                >
                  {formatCount(row.effectRuns)}
                </DetailRow>
              ) : null}
              <DetailRow label="Operations per run">{row.opsPerRun.toFixed(1)}</DetailRow>
              <DetailRow label="Cost per run with an agent (est.)">
                {formatUsd(row.agentOnlyUsdPerRun)}
              </DetailRow>
              <DetailRow label="Cost of the counted runs with an agent (est.)">
                {formatUsd(row.agentOnlyUsd.p50)}
              </DetailRow>
              {isScript(row) ? (
                <DetailRow label="Each run is priced as">
                  <span className="font-sans">{scriptPricing(row)}</span>
                </DetailRow>
              ) : (
                <>
                  <DetailRow label="Cost of the counted runs (est.)">
                    {formatUsd(row.actualUsd)}
                  </DetailRow>
                  {row.estimatedLlmUsd > 0 ? (
                    <DetailRow label="LLM calls with no recorded cost (est.)">
                      {formatUsd(row.estimatedLlmUsd)}
                    </DetailRow>
                  ) : null}
                </>
              )}
            </dl>
          </CardContent>
        </Card>
        <Card className="gap-2 py-4">
          <CardHeader className="px-5">
            <CardTitle>How it is computed</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 px-5 text-xs leading-relaxed text-muted-foreground">
            {isScript(row) ? <ScriptMethod row={row} /> : <WorkflowMethod />}
            <p>{note}</p>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

export function WorkflowSavingsHeaderAmount({
  workflowId,
  onOpen,
}: {
  workflowId: string;
  onOpen: () => void;
}) {
  return <SavingsHeaderAmount target={{ workflowId }} onOpen={onOpen} />;
}

export function WorkflowSavingsTab({ workflowId }: { workflowId: string }) {
  return <SavingsTab target={{ workflowId }} />;
}
