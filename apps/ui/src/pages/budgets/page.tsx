import type { ColDef, ICellRendererParams } from "ag-grid-community";
import { ChevronDown, ChevronRight, Pencil, Plus, Trash2 } from "lucide-react";
import { type ReactNode, useId, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useAgents } from "@/api/hooks/use-agents";
import {
  useBudgetRefusals,
  useBudgets,
  useDeleteBudget,
  useDeletePricing,
  useInsertPricing,
  usePricing,
  useUpsertBudget,
} from "@/api/hooks/use-budgets";
import { useUsageSummary } from "@/api/hooks/use-costs";
import { useModelsCatalog } from "@/api/hooks/use-models-catalog";
import { useLogs } from "@/api/hooks/use-stats";
import type {
  Agent,
  Budget,
  BudgetRefusalNotification,
  PricingProvider,
  PricingRow,
  PricingTokenClass,
} from "@/api/types";
import { DataGrid, HIDE_WHEN_COMPACT } from "@/components/shared/data-grid";
import { harnessLabel } from "@/components/shared/harness-cell";
import { HarnessIcon } from "@/components/shared/harness-icon";
import { MobileList, MobileListRow } from "@/components/shared/mobile-list";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { MiddleTruncation } from "@/components/ui/middle-truncation";
import { PageHeader } from "@/components/ui/page-header";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { useIsMobile } from "@/hooks/use-mobile";
import { pricingModelOptions } from "@/lib/agent-runtime-models";
import { formatCost } from "@/lib/cost-format";
import { cn, formatSmartTime, formatUTCTime } from "@/lib/utils";

// ─── helpers ──────────────────────────────────────────────────────────────────

// Phase 12a — defer to the shared `formatCost`. `fractionDigits` maps to
// the numeric precision preset.
function formatUsd(value: number, fractionDigits = 2): string {
  return formatCost(value, { precision: fractionDigits });
}

function todayISO(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Returns a tailwind utility class for the spend bar fill, color-coded by
 * usage ratio: success (<70%), warning (70-99%), error (≥100%).
 */
function spendBarColor(ratio: number): string {
  if (ratio >= 1) return "bg-status-error";
  if (ratio >= 0.7) return "bg-status-warning";
  return "bg-status-success";
}

function SpendBar({ spend, budget }: { spend: number; budget: number | null }) {
  // No limit set: no bar to fill, so draw none. Spend and the label keep an
  // explicit gap; inside a grid cell `justify-between` alone collapsed them
  // into "$342.32no budget".
  if (!budget || budget <= 0) {
    return (
      <div className="flex w-full items-baseline gap-2 text-xs">
        <span className="font-mono tabular-nums">{formatUsd(spend)}</span>
        <span className="text-muted-foreground">No limit</span>
      </div>
    );
  }
  const ratio = spend / budget;
  const pct = Math.min(100, Math.round(ratio * 100));
  return (
    <div className="w-full space-y-1">
      <div className="flex justify-between gap-2 text-xs">
        <span className="font-mono tabular-nums">
          {formatUsd(spend)} of {formatUsd(budget)}
        </span>
        <span
          className={cn(
            "font-mono tabular-nums",
            ratio >= 1 ? "text-status-error-strong" : "text-muted-foreground",
          )}
        >
          {pct}%
        </span>
      </div>
      <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
        <div
          className={cn("h-full transition-colors", spendBarColor(ratio))}
          // inline-style: dynamic computed width %
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}

// ─── budget edit dialog ───────────────────────────────────────────────────────

interface BudgetDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  scope: "global" | "agent";
  scopeId: string;
  scopeLabel: string;
  initialDailyBudgetUsd: number | null;
}

function BudgetDialog({
  open,
  onOpenChange,
  scope,
  scopeId,
  scopeLabel,
  initialDailyBudgetUsd,
}: BudgetDialogProps) {
  const [dailyBudgetUsd, setDailyBudgetUsd] = useState(
    initialDailyBudgetUsd != null ? String(initialDailyBudgetUsd) : "",
  );
  const upsert = useUpsertBudget();
  const inputId = useId();

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const value = Number.parseFloat(dailyBudgetUsd);
    if (!Number.isFinite(value) || value < 0) return;
    upsert.mutate(
      { scope, scopeId, dailyBudgetUsd: value },
      {
        onSuccess: () => onOpenChange(false),
      },
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <form onSubmit={handleSubmit}>
          <DialogHeader>
            <DialogTitle>
              {initialDailyBudgetUsd != null ? "Edit" : "Set"}{" "}
              {scope === "global" ? "global" : "agent"} budget
            </DialogTitle>
            <DialogDescription>
              {scope === "global"
                ? "The most that all agents together can spend in a day."
                : `The most that ${scopeLabel} can spend in a day.`}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <Label htmlFor={inputId}>Daily budget (USD) *</Label>
              <Input
                id={inputId}
                type="number"
                step="0.01"
                min={0}
                placeholder="10.00"
                value={dailyBudgetUsd}
                onChange={(e) => setDailyBudgetUsd(e.target.value)}
                required
                autoFocus
              />
              <p className="text-xs text-muted-foreground">
                Set to 0 to block all new tasks{scope === "global" ? "" : ` for ${scopeLabel}`}.
              </p>
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={upsert.isPending}>
              {upsert.isPending ? "Saving..." : "Save budget"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ─── pricing add dialog ───────────────────────────────────────────────────────

const NO_PRICES = "No prices set. The swarm uses the cost that each harness reports.";
const PRICING_PROVIDERS: PricingProvider[] = ["claude", "codex", "pi"];
const PRICING_TOKEN_CLASSES: PricingTokenClass[] = ["input", "cached_input", "output"];

/** "cached_input" as "Cached input". */
function tokenTypeLabel(tokenClass: string): string {
  const words = tokenClass.replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function PricingProviderName({ provider }: { provider: string }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <HarnessIcon harness={provider} className="size-3.5" />
      {harnessLabel(provider)}
    </span>
  );
}

function AddPricingDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [provider, setProvider] = useState<PricingProvider>("claude");
  const [model, setModel] = useState("");
  const [tokenClass, setTokenClass] = useState<PricingTokenClass>("input");
  const [pricePerMillionUsd, setPricePerMillionUsd] = useState("");
  const insert = useInsertPricing();
  const [error, setError] = useState<string | null>(null);
  const formId = useId();
  const { data: modelsCatalog } = useModelsCatalog();
  // Suggestions only: any id still works, including one the catalog lacks.
  const modelSuggestions = useMemo(
    () => pricingModelOptions(provider, modelsCatalog?.providers),
    [provider, modelsCatalog?.providers],
  );

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const price = Number.parseFloat(pricePerMillionUsd);
    if (!model.trim() || !Number.isFinite(price) || price < 0) return;
    insert.mutate(
      { provider, model: model.trim(), tokenClass, pricePerMillionUsd: price },
      {
        onSuccess: () => {
          setModel("");
          setPricePerMillionUsd("");
          onOpenChange(false);
        },
        onError: (err) => setError(err instanceof Error ? err.message : "Could not add the price."),
      },
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <form onSubmit={handleSubmit}>
          <DialogHeader>
            <DialogTitle>Add price</DialogTitle>
            <DialogDescription>
              The new price replaces the current one from now on. Earlier prices stay in the list.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label htmlFor={`${formId}-provider`}>Harness *</Label>
                <Select value={provider} onValueChange={(v) => setProvider(v as PricingProvider)}>
                  <SelectTrigger id={`${formId}-provider`} className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {PRICING_PROVIDERS.map((p) => (
                      <SelectItem key={p} value={p}>
                        <PricingProviderName provider={p} />
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label htmlFor={`${formId}-tokens`}>Token type *</Label>
                <Select
                  value={tokenClass}
                  onValueChange={(v) => setTokenClass(v as PricingTokenClass)}
                >
                  <SelectTrigger id={`${formId}-tokens`} className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {PRICING_TOKEN_CLASSES.map((c) => (
                      <SelectItem key={c} value={c}>
                        {tokenTypeLabel(c)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor={`${formId}-model`}>Model *</Label>
              <Input
                id={`${formId}-model`}
                list="pricing-model-suggestions"
                placeholder="Pick a model or type its ID"
                value={model}
                onChange={(e) => setModel(e.target.value)}
                required
              />
              <datalist id="pricing-model-suggestions">
                {modelSuggestions.map((option) => (
                  <option
                    key={option.id}
                    value={option.id}
                    label={[
                      option.label,
                      option.cost
                        ? `${formatCost(option.cost.input, { precision: 2, placeholder: "?" })} in and ${formatCost(option.cost.output, { precision: 2, placeholder: "?" })} out per 1M`
                        : null,
                    ]
                      .filter(Boolean)
                      .join(", ")}
                  />
                ))}
              </datalist>
            </div>
            <div className="space-y-2">
              <Label htmlFor={`${formId}-price`}>Price per 1M tokens (USD) *</Label>
              <Input
                id={`${formId}-price`}
                type="number"
                step="0.000001"
                min={0}
                placeholder="3.00"
                value={pricePerMillionUsd}
                onChange={(e) => setPricePerMillionUsd(e.target.value)}
                required
              />
            </div>
            {error ? <p className="text-xs text-status-error-strong">{error}</p> : null}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={insert.isPending}>
              {insert.isPending ? "Adding..." : "Add price"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ─── refusals row utilities ──────────────────────────────────────────────────

/** The budget that blocked the task. The server also sends "user", which the client type lacks. */
function refusedBy(cause: string | undefined): string {
  if (cause === "global") return "Global budget";
  if (cause === "agent") return "Agent budget";
  return cause === "user" ? "Person's budget" : (cause ?? "");
}

/** A titled block. No card: the grid inside draws its own border. */
function Section({
  title,
  action,
  children,
}: {
  title: ReactNode;
  action?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <section className="space-y-3">
      <div className="flex min-h-8 items-center justify-between gap-3">
        <h2 className="text-sm font-semibold">{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}

// ─── page ─────────────────────────────────────────────────────────────────────

export default function BudgetsPage() {
  const { data: budgets, isLoading: loadingBudgets } = useBudgets();
  const { data: agents, isLoading: loadingAgents } = useAgents();
  const today = todayISO();
  // NOTE: only `startDate` (today) — server compares createdAt lexicographically
  // against the date string, so passing endDate=today excludes records made
  // later that same day (`'2026-04-28T20:59:32Z' <= '2026-04-28'` is false).
  // Records past midnight UTC are filtered by startDate alone.
  const { data: todaysSummary, isLoading: loadingSummary } = useUsageSummary({
    startDate: today,
    groupBy: "agent",
  });
  const { data: refusals } = useBudgetRefusals(50);
  const { data: pricing, isLoading: loadingPricing } = usePricing();
  const { data: logs } = useLogs(200);

  const deleteBudget = useDeleteBudget();
  const deletePricing = useDeletePricing();

  const [budgetDialog, setBudgetDialog] = useState<{
    scope: "global" | "agent";
    scopeId: string;
    scopeLabel: string;
    initial: number | null;
  } | null>(null);
  const [pricingDialogOpen, setPricingDialogOpen] = useState(false);
  const [budgetDeleteTarget, setBudgetDeleteTarget] = useState<{
    scope: "global" | "agent";
    scopeId: string;
    label: string;
  } | null>(null);
  const [pricingDeleteTarget, setPricingDeleteTarget] = useState<PricingRow | null>(null);
  // Pricing is reference data; collapsed by default on phones.
  const isMobile = useIsMobile();
  const [pricingOpenChoice, setPricingOpenChoice] = useState<boolean | null>(null);
  const pricingOpen = pricingOpenChoice ?? !isMobile;
  const [pricingMobileLimit, setPricingMobileLimit] = useState(20);

  // Index helpers ------------------------------------------------------------

  const agentMap = useMemo(() => {
    const m = new Map<string, Agent>();
    agents?.forEach((a) => {
      m.set(a.id, a);
    });
    return m;
  }, [agents]);

  const todaysSpendByAgent = useMemo(() => {
    const m = new Map<string, number>();
    todaysSummary?.byAgent.forEach((row) => {
      m.set(row.agentId, row.costUsd);
    });
    return m;
  }, [todaysSummary]);

  const todaysGlobalSpend = todaysSummary?.totals.totalCostUsd ?? 0;

  const globalBudget = useMemo(
    () => budgets?.find((b) => b.scope === "global" && b.scopeId === "") ?? null,
    [budgets],
  );

  const agentBudgetMap = useMemo(() => {
    const m = new Map<string, Budget>();
    budgets?.forEach((b) => {
      if (b.scope === "agent" && b.scopeId) m.set(b.scopeId, b);
    });
    return m;
  }, [budgets]);

  const agentRows = useMemo(() => {
    if (!agents) return [];
    return agents
      .map((a) => {
        const budget = agentBudgetMap.get(a.id) ?? null;
        const spend = todaysSpendByAgent.get(a.id) ?? 0;
        return {
          agent: a,
          budget,
          spend,
        };
      })
      .sort((a, b) => {
        // Agents with budgets first, then highest spend.
        if (!!a.budget !== !!b.budget) return a.budget ? -1 : 1;
        return b.spend - a.spend;
      });
  }, [agents, agentBudgetMap, todaysSpendByAgent]);

  const auditLogs = useMemo(() => {
    if (!logs) return [];
    const auditTypes = new Set([
      "budget.upserted",
      "budget.deleted",
      "pricing.inserted",
      "pricing.deleted",
    ]);
    return logs.filter((l) => auditTypes.has(l.eventType as string)).slice(0, 25);
  }, [logs]);

  // Column defs --------------------------------------------------------------

  const agentColumnDefs = useMemo<ColDef<(typeof agentRows)[number]>[]>(
    () => [
      // Smaller min widths + Updated hides when compact + Actions
      // pinned right, so the edit pencil stays on a phone screen.
      {
        headerName: "Agent",
        flex: 1,
        minWidth: 110,
        cellRenderer: (params: ICellRendererParams<(typeof agentRows)[number]>) => {
          const row = params.data;
          if (!row) return null;
          return (
            <Link
              to={`/agents/${row.agent.id}`}
              title={row.agent.name}
              className="line-clamp-2 whitespace-normal break-words font-medium leading-tight hover:underline"
              onClick={(e) => e.stopPropagation()}
            >
              {row.agent.name}
              {row.agent.isLead && row.agent.name.trim().toLowerCase() !== "lead" ? " (Lead)" : ""}
            </Link>
          );
        },
      },
      {
        headerName: "Spent today",
        flex: 2,
        minWidth: 130,
        cellRenderer: (params: ICellRendererParams<(typeof agentRows)[number]>) => {
          const row = params.data;
          if (!row) return null;
          return (
            <div className="py-2">
              <SpendBar spend={row.spend} budget={row.budget?.dailyBudgetUsd ?? null} />
            </div>
          );
        },
      },
      {
        headerName: "Budget changed",
        context: HIDE_WHEN_COMPACT,
        width: 160,
        cellRenderer: (params: ICellRendererParams<(typeof agentRows)[number]>) => {
          const row = params.data;
          if (!row?.budget) return <span className="text-muted-foreground">—</span>;
          return (
            <span className="text-xs text-muted-foreground">
              {formatSmartTime(new Date(row.budget.lastUpdatedAt).toISOString())}
            </span>
          );
        },
      },
      {
        headerName: "Actions",
        width: 100,
        pinned: "right",
        cellRenderer: (params: ICellRendererParams<(typeof agentRows)[number]>) => {
          const row = params.data;
          if (!row) return null;
          return (
            <div
              className="flex h-full items-center gap-1"
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => e.stopPropagation()}
            >
              <Button
                variant="outline"
                size="icon"
                className="h-7 w-7"
                onClick={() =>
                  setBudgetDialog({
                    scope: "agent",
                    scopeId: row.agent.id,
                    scopeLabel: row.agent.name,
                    initial: row.budget?.dailyBudgetUsd ?? null,
                  })
                }
                title={row.budget ? "Edit budget" : "Set budget"}
                aria-label={`${row.budget ? "Edit" : "Set"} budget for ${row.agent.name}`}
              >
                <Pencil className="h-3.5 w-3.5" />
              </Button>
              {row.budget ? (
                <Button
                  variant="destructive-outline"
                  size="icon"
                  className="h-7 w-7"
                  onClick={() =>
                    setBudgetDeleteTarget({
                      scope: "agent",
                      scopeId: row.agent.id,
                      label: row.agent.name,
                    })
                  }
                  title="Remove budget"
                  aria-label={`Remove budget for ${row.agent.name}`}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              ) : null}
            </div>
          );
        },
      },
    ],
    [],
  );

  const refusalColumnDefs = useMemo<ColDef<BudgetRefusalNotification>[]>(
    () => [
      {
        field: "createdAt",
        headerName: "When",
        width: 160,
        cellRenderer: (params: ICellRendererParams<BudgetRefusalNotification>) => {
          if (!params.value) return null;
          const iso = new Date(params.value).toISOString();
          return (
            <span className="text-xs text-muted-foreground" title={formatUTCTime(iso)}>
              {formatSmartTime(iso)}
            </span>
          );
        },
      },
      {
        field: "cause",
        headerName: "Blocked by",
        width: 140,
        valueFormatter: (params) => refusedBy(params.value),
      },
      {
        headerName: "Agent",
        flex: 1,
        minWidth: 160,
        valueGetter: (params) =>
          agentMap.get(params.data?.agentId ?? "")?.name ?? params.data?.agentId,
        cellRenderer: (params: ICellRendererParams<BudgetRefusalNotification>) => {
          const agentId = params.data?.agentId;
          if (!agentId) return null;
          const name = agentMap.get(agentId)?.name ?? `${agentId.slice(0, 8)}...`;
          return (
            <Link
              to={`/agents/${agentId}`}
              className="hover:underline"
              onClick={(e) => e.stopPropagation()}
            >
              {name}
            </Link>
          );
        },
      },
      {
        headerName: "Spent that day",
        flex: 1,
        minWidth: 180,
        cellRenderer: (params: ICellRendererParams<BudgetRefusalNotification>) => {
          const r = params.data;
          if (!r) return null;
          const spend = r.cause === "global" ? r.globalSpendUsd : r.agentSpendUsd;
          const budget = r.cause === "global" ? r.globalBudgetUsd : r.agentBudgetUsd;
          if (budget == null) return <span className="text-muted-foreground">—</span>;
          return (
            <span className="font-mono text-xs tabular-nums">
              {formatUsd(spend ?? 0)} of {formatUsd(budget)}
            </span>
          );
        },
      },
      {
        headerName: "Task",
        flex: 1,
        minWidth: 140,
        cellRenderer: (params: ICellRendererParams<BudgetRefusalNotification>) => {
          const id = params.data?.taskId;
          if (!id) return null;
          return (
            <Link
              to={`/tasks/${id}`}
              className="font-mono text-xs hover:underline"
              onClick={(e) => e.stopPropagation()}
            >
              {id.slice(0, 8)}
            </Link>
          );
        },
      },
      {
        headerName: "Follow-up task",
        flex: 1,
        minWidth: 140,
        cellRenderer: (params: ICellRendererParams<BudgetRefusalNotification>) => {
          const id = params.data?.followUpTaskId;
          if (!id) return <span className="text-muted-foreground">—</span>;
          return (
            <Link
              to={`/tasks/${id}`}
              className="font-mono text-xs hover:underline"
              onClick={(e) => e.stopPropagation()}
            >
              {id.slice(0, 8)}
            </Link>
          );
        },
      },
    ],
    [agentMap],
  );

  const pricingColumnDefs = useMemo<ColDef<PricingRow>[]>(
    () => [
      {
        field: "provider",
        headerName: "Harness",
        // Harness and In use from hide when compact; Model
        // middle-truncates so the unique suffix shows; delete pinned right.
        context: HIDE_WHEN_COMPACT,
        width: 120,
        cellRenderer: (params: ICellRendererParams<PricingRow>) =>
          params.value ? <PricingProviderName provider={params.value} /> : null,
      },
      {
        field: "model",
        headerName: "Model",
        flex: 1,
        minWidth: 140,
        cellRenderer: (params: ICellRendererParams<PricingRow>) => (
          <div className="flex h-full min-w-0 items-center" title={params.value}>
            <MiddleTruncation className="min-w-0 flex-1" minEnd={14}>
              {params.value ?? ""}
            </MiddleTruncation>
          </div>
        ),
      },
      {
        field: "tokenClass",
        headerName: "Token type",
        width: 130,
        valueFormatter: (params) => tokenTypeLabel(params.value ?? ""),
      },
      {
        field: "pricePerMillionUsd",
        headerName: "Price per 1M tokens",
        width: 170,
        cellRenderer: (params: ICellRendererParams<PricingRow>) => (
          <span className="font-mono text-xs tabular-nums">
            {formatCost(params.value, { precision: "precise" })}
          </span>
        ),
      },
      {
        field: "effectiveFrom",
        headerName: "In use from",
        context: HIDE_WHEN_COMPACT,
        width: 180,
        cellRenderer: (params: ICellRendererParams<PricingRow>) => {
          if (!params.data) return null;
          // Built-in prices start at 0: they apply until a later price replaces them.
          if (!params.value) return <span className="text-xs text-muted-foreground">Built-in</span>;
          const iso = new Date(params.value).toISOString();
          return (
            <span className="text-xs text-muted-foreground" title={formatUTCTime(iso)}>
              {formatSmartTime(iso)}
            </span>
          );
        },
      },
      {
        headerName: "",
        width: 56,
        pinned: "right",
        cellRenderer: (params: ICellRendererParams<PricingRow>) => {
          const row = params.data;
          if (!row) return null;
          return (
            <div
              className="flex h-full items-center"
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => e.stopPropagation()}
            >
              <Button
                variant="destructive-outline"
                size="icon"
                className="h-7 w-7"
                onClick={() => setPricingDeleteTarget(row)}
                title="Delete price"
                aria-label={`Delete ${tokenTypeLabel(row.tokenClass).toLowerCase()} price for ${row.model}`}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            </div>
          );
        },
      },
    ],
    [],
  );

  // ─── render ─────────────────────────────────────────────────────────────────

  return (
    // Inner scroller only at lg+.
    <div className="space-y-6 lg:flex-1 lg:min-h-0 lg:overflow-y-auto">
      <PageHeader title="Budgets & spend" />

      {/* Global budget */}
      <Card>
        <CardHeader>
          <CardTitle className="text-sm font-semibold">Global daily budget</CardTitle>
          <CardAction className="flex gap-2">
            <Button
              size="sm"
              variant={loadingBudgets || globalBudget ? "outline" : "default"}
              onClick={() =>
                setBudgetDialog({
                  scope: "global",
                  scopeId: "",
                  scopeLabel: "global",
                  initial: globalBudget?.dailyBudgetUsd ?? null,
                })
              }
            >
              <Pencil className="h-3.5 w-3.5" />
              {globalBudget ? "Edit budget" : "Set budget"}
            </Button>
            {globalBudget ? (
              <Button
                size="sm"
                variant="destructive-outline"
                onClick={() =>
                  setBudgetDeleteTarget({ scope: "global", scopeId: "", label: "global" })
                }
              >
                <Trash2 className="h-3.5 w-3.5" />
                Remove budget
              </Button>
            ) : null}
          </CardAction>
        </CardHeader>
        <CardContent>
          {loadingBudgets || loadingSummary ? (
            <Skeleton className="h-9 w-full" />
          ) : (
            <div className="space-y-1">
              <p className="text-xs text-muted-foreground">Spent today by all agents</p>
              <SpendBar spend={todaysGlobalSpend} budget={globalBudget?.dailyBudgetUsd ?? null} />
            </div>
          )}
        </CardContent>
      </Card>

      {/* Per-agent budgets */}
      <Section title="Daily budgets by agent">
        <DataGrid
          rowData={agentRows}
          columnDefs={agentColumnDefs}
          loading={loadingAgents || loadingSummary || loadingBudgets}
          emptyMessage="No agents found"
          domLayout="autoHeight"
          paginationQueryKey="budgetAgents"
        />
      </Section>

      {/* Refusals: shown only when a budget blocked a task. */}
      {refusals && refusals.length > 0 ? (
        <Section title="Tasks blocked by a budget">
          <DataGrid
            rowData={refusals}
            columnDefs={refusalColumnDefs}
            domLayout="autoHeight"
            paginationQueryKey="budgetRefusals"
          />
        </Section>
      ) : null}

      {/* Pricing */}
      <Section
        title={
          <button
            type="button"
            className="inline-flex items-center gap-1.5 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
            aria-expanded={pricingOpen}
            onClick={() => setPricingOpenChoice(!pricingOpen)}
          >
            {pricingOpen ? (
              <ChevronDown aria-hidden className="size-4 text-muted-foreground" />
            ) : (
              <ChevronRight aria-hidden className="size-4 text-muted-foreground" />
            )}
            Token prices
          </button>
        }
        action={
          <Button size="sm" variant="outline" onClick={() => setPricingDialogOpen(true)}>
            <Plus className="h-3.5 w-3.5" />
            Add price
          </Button>
        }
      >
        {pricingOpen ? (
          isMobile ? (
            // Phones list prices: full model id (wraps), token type and
            // price on the meta line, delete in its own tap target. 20 at a time.
            <MobileList
              label="Token prices"
              loading={loadingPricing}
              emptyMessage={NO_PRICES}
              className="flex-none overflow-hidden"
              footer={
                (pricing?.length ?? 0) > pricingMobileLimit ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="w-full"
                    onClick={() => setPricingMobileLimit((n) => n + 20)}
                  >
                    Show 20 more of {(pricing?.length ?? 0).toLocaleString()}
                  </Button>
                ) : null
              }
            >
              {(pricing ?? []).slice(0, pricingMobileLimit).map((row) => (
                <MobileListRow
                  key={`${row.provider}:${row.model}:${row.tokenClass}:${row.effectiveFrom}`}
                  title={<span className="font-mono text-xs">{row.model}</span>}
                  titleLines="full"
                  meta={[
                    tokenTypeLabel(row.tokenClass),
                    <span key="price">
                      <span className="font-mono tabular-nums text-foreground">
                        {formatCost(row.pricePerMillionUsd, { precision: "precise" })}
                      </span>{" "}
                      per 1M
                    </span>,
                    <PricingProviderName key="provider" provider={row.provider} />,
                  ]}
                  controls={[
                    <Button
                      key="delete"
                      variant="destructive-outline"
                      size="icon"
                      className="h-7 w-7"
                      onClick={() => setPricingDeleteTarget(row)}
                      aria-label={`Delete ${tokenTypeLabel(row.tokenClass).toLowerCase()} price for ${row.model}`}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>,
                  ]}
                />
              ))}
            </MobileList>
          ) : (
            <DataGrid
              rowData={pricing ?? []}
              columnDefs={pricingColumnDefs}
              loading={loadingPricing}
              emptyMessage={NO_PRICES}
              domLayout="autoHeight"
              paginationQueryKey="budgetPricing"
            />
          )
        ) : null}
      </Section>

      {/* Audit feed: shown only after a first change. */}
      {auditLogs.length > 0 ? (
        <Section title="Recent budget and price changes">
          <ul className="divide-y divide-border-subtle text-sm">
            {auditLogs.map((log) => {
              const meta = log.metadata ? JSON.parse(log.metadata) : {};
              return (
                <li key={log.id} className="flex flex-wrap items-baseline gap-x-4 gap-y-0.5 py-2">
                  <span className="min-w-0 [overflow-wrap:anywhere]">
                    {auditSentence(
                      log.eventType,
                      meta,
                      (id) => agentMap.get(id)?.name ?? `agent ${id.slice(0, 8)}`,
                    )}
                  </span>
                  <span className="ml-auto flex items-baseline gap-4 text-xs text-muted-foreground">
                    {meta.apiKeyFingerprint ? (
                      <span>
                        API key <span className="font-mono">{meta.apiKeyFingerprint}</span>
                      </span>
                    ) : null}
                    <span title={formatUTCTime(log.createdAt)}>
                      {formatSmartTime(log.createdAt)}
                    </span>
                  </span>
                </li>
              );
            })}
          </ul>
        </Section>
      ) : null}

      {/* Dialogs */}
      {budgetDialog ? (
        <BudgetDialog
          open
          onOpenChange={(open) => !open && setBudgetDialog(null)}
          scope={budgetDialog.scope}
          scopeId={budgetDialog.scopeId}
          scopeLabel={budgetDialog.scopeLabel}
          initialDailyBudgetUsd={budgetDialog.initial}
        />
      ) : null}
      <AddPricingDialog open={pricingDialogOpen} onOpenChange={setPricingDialogOpen} />

      <AlertDialog
        open={!!budgetDeleteTarget}
        onOpenChange={(open) => !open && setBudgetDeleteTarget(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {budgetDeleteTarget?.scope === "global"
                ? "Remove the global budget?"
                : `Remove the budget for ${budgetDeleteTarget?.label ?? "this agent"}?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              New tasks can then spend without this daily limit. Running tasks do not change.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (!budgetDeleteTarget) return;
                deleteBudget.mutate(
                  { scope: budgetDeleteTarget.scope, scopeId: budgetDeleteTarget.scopeId },
                  { onSuccess: () => setBudgetDeleteTarget(null) },
                );
              }}
            >
              Remove budget
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={!!pricingDeleteTarget}
        onOpenChange={(open) => !open && setPricingDeleteTarget(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this price?</AlertDialogTitle>
            <AlertDialogDescription>
              Delete a price only to correct a mistake. To change a price, add a new one.
              {pricingDeleteTarget ? (
                <span className="mt-2 block text-foreground">
                  <span className="block font-mono text-xs [overflow-wrap:anywhere]">
                    {pricingDeleteTarget.model}
                  </span>
                  {formatCost(pricingDeleteTarget.pricePerMillionUsd, { precision: "precise" })} per
                  1M {tokenTypeLabel(pricingDeleteTarget.tokenClass).toLowerCase()} tokens on{" "}
                  {harnessLabel(pricingDeleteTarget.provider)}, in use from{" "}
                  {formatUTCTime(new Date(pricingDeleteTarget.effectiveFrom).toISOString())}
                </span>
              ) : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (!pricingDeleteTarget) return;
                deletePricing.mutate(
                  {
                    provider: pricingDeleteTarget.provider,
                    model: pricingDeleteTarget.model,
                    tokenClass: pricingDeleteTarget.tokenClass,
                    effectiveFrom: pricingDeleteTarget.effectiveFrom,
                  },
                  { onSuccess: () => setPricingDeleteTarget(null) },
                );
              }}
            >
              Delete price
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/** One audit entry as a sentence. Budgets and prices are the only events in the list. */
function auditSentence(
  eventType: string,
  meta: Record<string, unknown>,
  agentName: (id: string) => string,
): string {
  if (eventType === "budget.upserted" || eventType === "budget.deleted") {
    const before = (meta.before as { dailyBudgetUsd?: number } | null)?.dailyBudgetUsd;
    const after = (meta.after as { dailyBudgetUsd?: number } | null)?.dailyBudgetUsd;
    const scopeId = String(meta.scopeId ?? "");
    const budget =
      scopeId === ""
        ? "Global budget"
        : meta.scope === "agent"
          ? `Budget for ${agentName(scopeId)}`
          : `Budget for ${meta.scope} ${scopeId}`;
    if (eventType === "budget.deleted") {
      return before == null ? `${budget} removed` : `${budget} removed, was ${formatUsd(before)}`;
    }
    return before == null
      ? `${budget} set to ${formatCost(after, { precision: 2 })}`
      : `${budget} changed from ${formatUsd(before)} to ${formatCost(after, { precision: 2 })}`;
  }
  if (eventType === "pricing.inserted" || eventType === "pricing.deleted") {
    const price = `${meta.model}, ${tokenTypeLabel(String(meta.tokenClass)).toLowerCase()} tokens`;
    if (eventType === "pricing.inserted") {
      return `Price added for ${price}: $${meta.pricePerMillionUsd} per 1M`;
    }
    const from = Number(meta.effectiveFrom);
    return Number.isFinite(from)
      ? `Price deleted for ${price}, in use from ${formatSmartTime(new Date(from).toISOString())}`
      : `Price deleted for ${price}`;
  }
  return JSON.stringify(meta);
}
