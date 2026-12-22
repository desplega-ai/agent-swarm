import { isChatgptSubscriptionModel } from "@desplega/model-catalog";
import {
  isCancelledError,
  type UseQueryResult,
  useQueries,
  useQueryClient,
} from "@tanstack/react-query";
import { AlertCircle, Bot, Gauge } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useUpdateAgentRuntime } from "@/api/hooks/use-agents";
import { resolvedConfigsQuery } from "@/api/hooks/use-config-api";
import type { EnvPresenceMap } from "@/api/hooks/use-integrations-meta";
import { useModelTiers } from "@/api/hooks/use-model-tiers";
import { useModelsCatalog } from "@/api/hooks/use-models-catalog";
import type {
  AgentWithTasks,
  OnboardingAgentsMethod,
  ReasoningEffortLevel,
  SwarmConfig,
} from "@/api/types";
import { HarnessIcon } from "@/components/shared/harness-icon";
import { ModelLabel } from "@/components/shared/model-logo";
import { REASONING_EFFORT_LABEL } from "@/components/shared/reasoning-effort-icon";
import { SetupCard } from "@/components/shared/setup-card";
import { SetupChip } from "@/components/shared/setup-chip";
import { StatusIcon } from "@/components/shared/status-icon";
import { SegmentedControl, type SegmentedControlOption } from "@/components/ui/segmented-control";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  type AutosavePhase,
  useAutosave,
  useContinueAction,
  useContinueHold,
} from "@/hooks/use-autosave";
import {
  HARNESS_LABEL,
  hasRuntimeCredential,
  type LiveModelsCatalog,
} from "@/lib/agent-runtime-models";
import { formatCost } from "@/lib/cost-format";
import {
  DIAL_LEVEL_LABEL,
  DIAL_LEVELS,
  type DialContext,
  type DialHarness,
  type DialLevel,
  type DialPosition,
  type DialSetting,
  dialHarness,
  dialMatches,
  dialPrice,
  dialSetting,
  dialSettingApplied,
} from "@/lib/model-dial";
import { cn } from "@/lib/utils";
import { AgentRoleChip } from "../../components/agent-role-chip";
import type { StepProps } from "../../step-contract";

/** Who picks the model for a harness without a dial. */
const MANAGED_BY: Record<string, string> = {
  devin: "Managed by Devin",
  "claude-managed": "Managed by Anthropic",
  acp: "Managed by the ACP server",
  vibe: "Managed by Mistral Vibe",
};

/** Every agent defaults to it (Taras, 2026-09-24). */
const RECOMMENDED: DialLevel = "optimal";

const LEVEL_BLURB: Record<DialLevel, string> = {
  cheap: "Lowest cost. Fine for routine work.",
  optimal: "The best balance of quality and cost.",
  max: "The strongest models, at the highest cost.",
};

const NOT_APPLIED = "Not applied yet. Continue applies Optimal.";
/** A stored model reaches the agent when its next task starts. */
const SAVED_NOTE = "Saved. Applies to the next task.";
const LOAD_FAILED = "The model did not load, so Continue skips this agent. Click to retry.";

/** A level the operator picked. `nonce` makes a repeated pick store again (a retry). */
interface Intent {
  level: DialLevel;
  nonce: number;
}

/** Where one agent's save is. `RowSave` reports it, the row and the card header show it. */
interface SaveState {
  phase: AutosavePhase;
  error: string | null;
}

/** "1 agent", "3 agents". */
const agentCount = (n: number) => `${n} agent${n === 1 ? "" : "s"}`;

interface Row {
  agent: AgentWithTasks;
  /** `null`: the harness picks its own model (Devin, Claude Managed, ACP) or is unknown. */
  harness: DialHarness | null;
  /** A dial row's resolved config or the model tiers are still loading (or loading again after a failure). */
  loading: boolean;
  /** A dial row's resolved config or the model tiers did not load: Continue skips this agent. */
  loadFailed: boolean;
  /** Load the resolved config and the model tiers again. */
  retry: () => void;
  model: string;
  effort: string;
  position: DialPosition | null;
  intent: Intent | undefined;
  /** What to store now: the setting of the picked level. */
  target: DialSetting | null;
  applied: boolean;
  /** The level the dial shows. `null` selects none (custom model, or loading). */
  shown: DialLevel | null;
  /** No model override yet: Continue stores Optimal. */
  notApplied: boolean;
  /** The dial context of this row: a pi agent on a subscription model stays on the subscription. */
  context: DialContext;
}

function configValue(configs: SwarmConfig[] | undefined, key: string): SwarmConfig | undefined {
  return configs?.find((c) => c.key === key);
}

/** The model tiers every dial level reads (`useModelTiers`). */
interface TiersState {
  status: "loading" | "failed" | "ready";
  retry: () => void;
}

function buildRow(
  agent: AgentWithTasks,
  query: UseQueryResult<SwarmConfig[]>,
  intent: Intent | undefined,
  remembered: DialLevel | undefined,
  baseContext: DialContext,
  tiers: TiersState,
  /** A save of this agent is in flight: the stored setting can be stale. */
  writing: boolean,
): Row {
  const harness = dialHarness(agent.harnessProvider);
  const configs = query.data;
  const loaded = configs !== undefined;
  const model = configValue(configs, "MODEL_OVERRIDE")?.value ?? "";
  const effort = configValue(configs, "REASONING_EFFORT_OVERRIDE")?.value ?? "";
  const context = rowContext(harness, model, baseContext);
  const matches = harness ? dialMatches(harness, model, effort, context) : [];
  const first = matches.length > 0 ? matches[0] : undefined;
  // A model outside the dial (Custom) changes only on an explicit pick. The
  // step 3 harness switch already moved a dial level to the new harness.
  const position: DialPosition | null = harness && model ? (first ?? "custom") : null;
  const target = harness && intent ? dialSetting(harness, intent.level, context) : null;
  // Two levels can store the same setting (dsh): show the one the operator picked.
  const stored = remembered && matches.includes(remembered) ? remembered : first;
  const notApplied = Boolean(harness) && loaded && !model && !intent;
  return {
    agent,
    harness,
    // Only a dial row needs its resolved config and the tiers: without the tiers
    // no level has a model, so the row never shows or writes a guess.
    loading:
      Boolean(harness) &&
      ((!loaded && (query.isPending || query.isFetching)) || tiers.status === "loading"),
    loadFailed:
      Boolean(harness) &&
      ((!loaded && query.isError && !query.isFetching) || tiers.status === "failed"),
    retry: () => {
      void query.refetch();
      if (tiers.status === "failed") tiers.retry();
    },
    model,
    effort,
    position,
    intent,
    target,
    // While a write runs, the stored setting is the one from before it. A pick
    // that matches it is not applied yet: the write can still change it.
    applied: target ? !writing && dialSettingApplied(target, model, effort) : false,
    shown: intent?.level ?? stored ?? (notApplied ? RECOMMENDED : null),
    notApplied,
    context,
  };
}

/** pi on a ChatGPT subscription model (`openai-codex/<id>`) gets the subscription's levels. */
function rowContext(harness: DialHarness | null, model: string, context: DialContext): DialContext {
  return harness === "pi" && isChatgptSubscriptionModel(model)
    ? { ...context, chatgpt: true }
    : context;
}

/** "High effort · $5.00 in, $25.00 out per 1M tokens" for a model. */
function modelDetails(
  harness: DialHarness,
  model: string,
  effort: string | null,
  catalog: LiveModelsCatalog | null,
): string | null {
  const price = dialPrice({ harness, model, effort: null, custom: false }, catalog);
  const details = [
    effort ? `${REASONING_EFFORT_LABEL[effort as ReasoningEffortLevel] ?? effort} effort` : null,
    price
      ? `${formatCost(price.input, { precision: 2, placeholder: "?" })} in, ${formatCost(price.output, { precision: 2, placeholder: "?" })} out per 1M tokens`
      : null,
  ].filter(Boolean);
  return details.length > 0 ? details.join(" · ") : null;
}

/** Pretty name, exact id, effort, and price of one model, for a tooltip. */
function ModelTip({
  harness,
  model,
  effort,
  note,
}: {
  harness: DialHarness;
  model: string;
  effort: string | null;
  note?: string;
}) {
  const { data: modelsCatalog } = useModelsCatalog();
  const details = modelDetails(harness, model, effort, modelsCatalog?.providers ?? null);
  return (
    <span className="flex flex-col gap-0.5">
      <ModelLabel model={model} className="font-medium" />
      <span className="font-mono opacity-70">{model}</span>
      {details ? <span className="opacity-70">{details}</span> : null}
      {note ? <span className="opacity-70">{note}</span> : null}
    </span>
  );
}

function levelOptions(
  describe: (level: DialLevel) => Pick<SegmentedControlOption<DialLevel>, "tooltip" | "disabled">,
): SegmentedControlOption<DialLevel>[] {
  return DIAL_LEVELS.map((level) => ({
    value: level,
    label: DIAL_LEVEL_LABEL[level],
    ...describe(level),
  }));
}

/**
 * Step 4: one dial per agent (Cheap, Optimal, Max) that stores a concrete
 * model and effort for the agent's harness. The level tiles set every agent
 * at once. Picks store at once. Viewing never stores: agents without a model
 * override show Optimal (recommended) with a hollow dot, and Continue stores
 * Optimal for them, then completes the step with the level every agent got.
 * Continue waits until every dial row and the model tiers have loaded: a level
 * is the model of a Model Tier, so nothing shows or stores before they do.
 * When every agent picks its own model, Continue skips the step.
 */
export function AgentModels({
  agents,
  agentsLoading,
  configs,
  presence,
  completed,
  onComplete,
  onSkip,
  setContinueAction,
}: {
  agents: AgentWithTasks[];
  agentsLoading: boolean;
  /** Global config rows, to see a stored OpenRouter key. */
  configs: SwarmConfig[];
  presence: EnvPresenceMap;
  /** The method the step is done with, `null` while it is not done. */
  completed: OnboardingAgentsMethod | null;
  onComplete: (method: OnboardingAgentsMethod) => Promise<void>;
  /** Skip the step. `null` while it is settled. */
  onSkip: (() => Promise<void>) | null;
  setContinueAction: StepProps["setContinueAction"];
}) {
  const queryClient = useQueryClient();
  const listed = useMemo(
    () =>
      agents
        // Extension identities are API principals, not workers.
        .filter((a) => a.role !== "extension")
        .sort((a, b) => Number(b.isLead) - Number(a.isLead) || a.name.localeCompare(b.name)),
    [agents],
  );
  const openrouter = hasRuntimeCredential("OPENROUTER_API_KEY", configs, presence);
  const { data: modelsCatalog } = useModelsCatalog();
  const catalog = modelsCatalog?.providers ?? null;
  const tiersQuery = useModelTiers();
  const tiers = tiersQuery.data ?? null;
  const context = useMemo<DialContext>(
    () => ({ openrouter, catalog, tiers }),
    [openrouter, catalog, tiers],
  );
  const { refetch: refetchTiers } = tiersQuery;
  const tiersState = useMemo<TiersState>(
    () => ({
      status: tiers ? "ready" : tiersQuery.isError && !tiersQuery.isFetching ? "failed" : "loading",
      retry: () => void refetchTiers(),
    }),
    [tiers, tiersQuery.isError, tiersQuery.isFetching, refetchTiers],
  );

  // The call and cache entry of `useResolvedConfigs({ agentId })`, one per agent.
  const resolved = useQueries({
    queries: listed.map((agent) => ({
      ...resolvedConfigsQuery({ agentId: agent.id }),
      // A save refetches its own row; other changes can arrive slower.
      refetchInterval: 30_000,
    })),
  });

  const [intents, setIntents] = useState<Record<string, Intent>>({});
  const [remembered, setRemembered] = useState<Record<string, DialLevel>>({});
  const [saves, setSaves] = useState<Record<string, SaveState>>({});
  // The level tiles fit most swarms: the per-agent rows wait behind a toggle.
  const [customizing, setCustomizing] = useState(false);
  const nonce = useRef(0);

  const reportSave = useCallback((id: string, next: SaveState | null) => {
    setSaves((prev) => {
      const current = prev[id];
      if (!next) {
        if (!current) return prev;
        const { [id]: _, ...rest } = prev;
        return rest;
      }
      if (current?.phase === next.phase && current.error === next.error) return prev;
      return { ...prev, [id]: next };
    });
  }, []);

  const pick = useCallback((ids: string[], level: DialLevel) => {
    nonce.current += 1;
    const intent = { level, nonce: nonce.current };
    setIntents((prev) => ({ ...prev, ...Object.fromEntries(ids.map((id) => [id, intent])) }));
    setRemembered((prev) => ({ ...prev, ...Object.fromEntries(ids.map((id) => [id, level])) }));
  }, []);

  // The stored setting caught up with the pick: stop driving writes from it.
  const settle = useCallback((id: string, settled: number) => {
    setIntents((prev) => {
      if (prev[id]?.nonce !== settled) return prev;
      const { [id]: _, ...rest } = prev;
      return rest;
    });
  }, []);

  const { mutateAsync: updateRuntime } = useUpdateAgentRuntime();
  const write = useCallback(
    async (agentId: string, setting: DialSetting) => {
      await updateRuntime({
        id: agentId,
        harnessProvider: setting.harness,
        model: setting.model,
        allowCustomModel: setting.custom,
        reasoningEffort: setting.effort,
      });
      // Another agent's save can cancel this refetch. Join its replacement
      // before marking this row saved, and let actual fetch failures surface.
      for (;;) {
        try {
          await queryClient.fetchQuery({ ...resolvedConfigsQuery({ agentId }), staleTime: 0 });
          break;
        } catch (error) {
          if (!isCancelledError(error)) throw error;
        }
      }
    },
    [updateRuntime, queryClient],
  );

  const rows = listed.map((agent, index) =>
    buildRow(
      agent,
      resolved[index],
      intents[agent.id],
      remembered[agent.id],
      context,
      tiersState,
      saves[agent.id]?.phase === "saving",
    ),
  );
  const dialRows = rows.filter((row) => row.harness !== null);
  useContinueHold(
    agentsLoading
      ? "Loading agents…"
      : dialRows.length > 0 && tiersState.status === "loading"
        ? "Loading model tiers…"
        : dialRows.some((row) => row.loading)
          ? "Loading agent settings…"
          : null,
  );
  // A row that did not load is left out: Continue skips it (its icon says so).
  const shownLevels = dialRows.filter((row) => !row.loadFailed).map((row) => row.shown);
  const allLevel =
    shownLevels.length > 0 &&
    shownLevels.every((level) => level !== null && level === shownLevels[0])
      ? shownLevels[0]
      : null;
  const harnessesInUse = [...new Set(dialRows.map((row) => row.harness as DialHarness))];
  // The tiles show pi's subscription levels when a pi agent runs on the subscription.
  const tilesContext = dialRows.some((row) => row.context.chatgpt)
    ? { ...context, chatgpt: true }
    : context;

  // Continue stores Optimal on agents that have no model override yet, then
  // completes the step with the level every agent got.
  const defaults = dialRows.filter((row) => row.notApplied);
  const method: OnboardingAgentsMethod = allLevel ?? "mixed";
  useContinueAction(
    (action) => setContinueAction(action, { unlocks: true }),
    dialRows.length > 0
      ? async () => {
          // Completing records the level every agent got: it must be stored first.
          if (dialRows.some((row) => row.intent && !row.applied)) {
            throw new Error("A model change did not save. Pick the level again, or skip.");
          }
          if (shownLevels.length === 0) {
            throw new Error("The agent settings did not load. Retry them, or skip.");
          }
          const results = await Promise.allSettled(
            defaults.map((row) => {
              const setting = dialSetting(row.harness as DialHarness, RECOMMENDED, row.context);
              // A tier with no model for this harness: never store a guess.
              if (!setting) {
                const harnessName = HARNESS_LABEL[row.harness as DialHarness] ?? row.harness;
                return Promise.reject(
                  new Error(
                    `No model is set for ${DIAL_LEVEL_LABEL[RECOMMENDED]} on ${harnessName}. Set its model tier on the Configuration page, or skip.`,
                  ),
                );
              }
              return write(row.agent.id, setting);
            }),
          );
          const failed = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
          if (failed.length > 0) {
            const reason = failed[0].reason instanceof Error ? ` ${failed[0].reason.message}` : "";
            throw new Error(
              `Could not apply Optimal to ${failed.length} agent${failed.length === 1 ? "" : "s"}.${reason}`,
            );
          }
          if (completed !== method) await onComplete(method);
        }
      : // Every agent picks its own model: nothing to set, so Continue does what Skip does.
        listed.length > 0 && !agentsLoading
        ? onSkip
        : null,
  );

  if (agentsLoading) {
    return (
      <div className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-3">
          {DIAL_LEVELS.map((level) => (
            <Skeleton key={level} className="h-28 rounded-xl" />
          ))}
        </div>
        <Skeleton className="h-40 rounded-xl" />
      </div>
    );
  }

  if (listed.length === 0) {
    return (
      <SetupCard
        icon={<Bot className="size-4" />}
        title="No agents online yet"
        description="Agents show here once they connect to the API. You can skip this step and pick models later in each agent's settings."
      />
    );
  }

  // One line for the closed per-agent card: saves, failures, then the levels.
  const rowSaves = dialRows.flatMap((row) => saves[row.agent.id] ?? []);
  const saving = rowSaves.some((s) => s.phase === "pending" || s.phase === "saving");
  const saveErrors = rowSaves.filter((s) => s.phase === "error").length;
  const loadErrors = dialRows.filter((row) => row.loadFailed).length;
  // A running task keeps the model it started with.
  const running = dialRows.reduce(
    (sum, row) => sum + (row.agent.capacity?.current ?? (row.agent.status === "busy" ? 1 : 0)),
    0,
  );
  const summary: { tone: "busy" | "error" | "saved" | "none"; text: string } = saving
    ? { tone: "busy", text: "Saving…" }
    : saveErrors > 0
      ? { tone: "error", text: `${agentCount(saveErrors)} did not save. Pick the level again.` }
      : loadErrors > 0
        ? { tone: "error", text: `${agentCount(loadErrors)} did not load. Open to retry.` }
        : rowSaves.some((s) => s.phase === "saved")
          ? {
              tone: "saved",
              text: `Saved. Applies to the next task${running > 0 ? ` (${running} running)` : ""}.`,
            }
          : {
              tone: "none",
              text: allLevel
                ? `${agentCount(dialRows.length)} on ${DIAL_LEVEL_LABEL[allLevel]}.`
                : "Agents use different levels.",
            };

  const rowList = (
    <ul className="divide-y divide-border-subtle">
      {rows.map((row) => (
        <AgentModelRow
          key={row.agent.id}
          row={row}
          save={saves[row.agent.id]}
          onPick={(level) => pick([row.agent.id], level)}
        />
      ))}
    </ul>
  );

  return (
    <div className="space-y-3">
      {/* Always mounted: a level tile stores for every agent while the rows are closed. */}
      {dialRows.map((row) => (
        <RowSave
          key={row.agent.id}
          row={row}
          onSettle={settle}
          write={write}
          onReport={reportSave}
        />
      ))}
      {dialRows.length > 0 ? (
        <>
          <LevelTiles
            value={allLevel}
            harnesses={harnessesInUse}
            context={tilesContext}
            onPick={(level) =>
              pick(
                dialRows.map((row) => row.agent.id),
                level,
              )
            }
          />
          <SetupCard
            icon={<Gauge className="size-4" />}
            title="Customize per agent"
            description={summary.text}
            status={
              summary.tone === "none" ? undefined : (
                <StatusIcon tone={summary.tone} focusable={false} label={summary.text} />
              )
            }
            collapsible={{ open: customizing, onOpenChange: setCustomizing }}
            bodyClassName="p-0"
          >
            {rowList}
          </SetupCard>
        </>
      ) : (
        <SetupCard
          icon={<Gauge className="size-4" />}
          title="Per agent"
          description="These agents pick their own models. Continue skips this step."
          bodyClassName="p-0"
        >
          {rowList}
        </SetupCard>
      )}
    </div>
  );
}

/** How long a level pick waits for another pick before it stores. */
const PICK_DEBOUNCE_MS = 400;

/**
 * The save of one agent's pick, with no markup. It stays mounted while the
 * per-agent rows are closed, so a level tile stores for every agent. The
 * row shows what it reports.
 */
function RowSave({
  row,
  onSettle,
  write,
  onReport,
}: {
  row: Row;
  onSettle: (agentId: string, nonce: number) => void;
  write: (agentId: string, setting: DialSetting) => Promise<void>;
  onReport: (agentId: string, save: SaveState | null) => void;
}) {
  const { agent, target, intent } = row;

  useEffect(() => {
    if (intent && row.applied) onSettle(agent.id, intent.nonce);
  }, [intent, row.applied, onSettle, agent.id]);

  // The value carries the pick nonce, so picking a level again retries a failed save.
  // Quick picks in a row store only the last one.
  const save = useAutosave({
    value: target && intent ? JSON.stringify([intent.nonce, target]) : "",
    dirty: target !== null && !row.applied,
    ready: true,
    delayMs: PICK_DEBOUNCE_MS,
    save: async (value) => {
      const [, setting] = JSON.parse(value) as [unknown, DialSetting];
      await write(agent.id, setting);
    },
  });

  useEffect(() => {
    onReport(agent.id, { phase: save.phase, error: save.error });
  }, [onReport, agent.id, save.phase, save.error]);
  useEffect(() => () => onReport(agent.id, null), [onReport, agent.id]);
  return null;
}

/** Why a level has no model: the tiers still load, or its tier names no model for the harness. */
function noModelNote(context: DialContext): string {
  return context.tiers
    ? "No model is set for this level on this harness. Set its model tier on the Configuration page."
    : "Loading model tiers…";
}

/**
 * The price per token of each level next to Cheap (Cheap is 1), from the list
 * price of input plus output per 1M tokens, summed over the harnesses in use.
 * `null` when a level has no model or no known price. Effort is not in it:
 * two levels on one model show the same number.
 */
function relativeTokenPrices(
  harnesses: DialHarness[],
  context: DialContext,
): Record<DialLevel, number> | null {
  const totals = DIAL_LEVELS.map((level) => {
    let total = 0;
    for (const harness of harnesses) {
      const setting = dialSetting(harness, level, context);
      const price = setting ? dialPrice(setting, context.catalog) : null;
      if (price?.input == null || price.output == null) return null;
      total += price.input + price.output;
    }
    return total;
  });
  const [base] = totals;
  if (!base || totals.some((total) => total === null)) return null;
  return Object.fromEntries(
    DIAL_LEVELS.map((level, i) => [level, (totals[i] as number) / base]),
  ) as Record<DialLevel, number>;
}

/** "1x", "1.7x", "12x". */
function formatRatio(ratio: number): string {
  return `${ratio < 10 ? Number(ratio.toFixed(1)) : Math.round(ratio)}x`;
}

/** Cheap, Optimal (recommended), Max: one tile per level, applied to every agent. */
function LevelTiles({
  value,
  harnesses,
  context,
  onPick,
}: {
  /** The level every agent shares, `null` when they differ. */
  value: DialLevel | null;
  harnesses: DialHarness[];
  context: DialContext;
  onPick: (level: DialLevel) => void;
}) {
  // Visible on every tile: touch screens have no hover for the price tooltip.
  const prices = relativeTokenPrices(harnesses, context);
  return (
    <fieldset className="grid gap-3 sm:grid-cols-3">
      <legend className="sr-only">Level for all agents</legend>
      {DIAL_LEVELS.map((level) => {
        const selected = value === level;
        // One line per model: two harnesses can run the same model (pi, opencode).
        const settings = [
          ...new Map(
            harnesses.flatMap((harness) => {
              const setting = dialSetting(harness, level, context);
              return setting ? [[`${setting.model}:${setting.effort}`, setting] as const] : [];
            }),
          ).values(),
        ];
        return (
          <Tooltip key={level}>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-pressed={selected}
                onClick={() => onPick(level)}
                className={cn(
                  "flex flex-col gap-2 rounded-xl border bg-card p-3.5 text-left shadow-sm hover:bg-accent/50 hover-linger transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
                  selected ? "border-primary/60 bg-primary/5 hover:bg-primary/10" : "border-border",
                )}
              >
                <span className="flex items-center gap-2">
                  <span
                    aria-hidden
                    className={cn(
                      "grid size-3.5 place-items-center rounded-full border",
                      selected ? "border-primary" : "border-muted-foreground/50",
                    )}
                  >
                    {selected ? <span className="size-1.5 rounded-full bg-primary" /> : null}
                  </span>
                  <span className="text-sm font-semibold">{DIAL_LEVEL_LABEL[level]}</span>
                  {level === RECOMMENDED ? (
                    <span className="ml-auto">
                      <SetupChip tone="info">Recommended</SetupChip>
                    </span>
                  ) : null}
                </span>
                <span className="text-xs text-muted-foreground">{LEVEL_BLURB[level]}</span>
                <span className="flex flex-col gap-1 text-xs">
                  {settings.length > 0 ? (
                    settings.map((setting) => (
                      <span
                        key={`${setting.model}:${setting.effort}`}
                        className="flex min-w-0 items-center gap-1.5"
                      >
                        <ModelLabel model={setting.model} />
                        {setting.effort ? (
                          <span className="shrink-0 text-muted-foreground">
                            {REASONING_EFFORT_LABEL[setting.effort]}
                          </span>
                        ) : null}
                      </span>
                    ))
                  ) : (
                    <span className="text-muted-foreground">
                      {context.tiers ? "No model for this level." : "Loading model tiers…"}
                    </span>
                  )}
                </span>
                {prices ? (
                  <span className="mt-auto text-xs text-muted-foreground">
                    Price per token:{" "}
                    <span className="font-mono tabular-nums text-foreground">
                      {formatRatio(prices[level])}
                    </span>
                  </span>
                ) : null}
              </button>
            </TooltipTrigger>
            <TooltipContent className="max-w-80">
              <span className="flex flex-col gap-2">
                {harnesses.map((harness) => {
                  const setting = dialSetting(harness, level, context);
                  return (
                    <span key={harness} className="flex flex-col gap-0.5">
                      <span className="opacity-70">{HARNESS_LABEL[harness] ?? harness}</span>
                      {setting ? (
                        <ModelTip harness={harness} model={setting.model} effort={setting.effort} />
                      ) : (
                        <span className="opacity-70">{noModelNote(context)}</span>
                      )}
                    </span>
                  );
                })}
              </span>
            </TooltipContent>
          </Tooltip>
        );
      })}
    </fieldset>
  );
}

function AgentModelRow({
  row,
  save,
  onPick,
}: {
  row: Row;
  /** What this agent's `RowSave` reported. */
  save: SaveState | undefined;
  onPick: (level: DialLevel) => void;
}) {
  const { agent, harness, context } = row;
  const phase = save?.phase ?? "idle";

  const harnessLabel = agent.harnessProvider
    ? (HARNESS_LABEL[agent.harnessProvider] ?? agent.harnessProvider)
    : "Unknown";

  let status: { tone: "busy" | "saved" | "dirty" | "error" | "none"; label?: string } | null;
  if (phase === "pending" || phase === "saving") status = { tone: "busy", label: "Saving…" };
  else if (phase === "error") status = { tone: "error", label: save?.error ?? "Not saved." };
  else if (row.loading) status = { tone: "busy", label: "Loading the current model…" };
  // `null`: the retry button takes the slot.
  else if (row.loadFailed) status = null;
  else if (row.notApplied) status = { tone: "dirty", label: NOT_APPLIED };
  else if (phase === "saved") status = { tone: "saved", label: SAVED_NOTE };
  else status = { tone: "none" };

  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5">
      <span className="flex min-w-0 flex-1 basis-48 items-center gap-2.5">
        <span className="w-14 shrink-0">
          <AgentRoleChip isLead={agent.isLead} />
        </span>
        <span className="flex min-w-0 flex-col gap-0.5">
          <span className="truncate text-sm font-medium">{agent.name}</span>
          <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <HarnessIcon harness={agent.harnessProvider} />
            {harnessLabel}
          </span>
        </span>
      </span>
      {harness ? (
        <span className="flex w-full min-w-0 flex-wrap items-center gap-x-4 gap-y-2 sm:ml-auto sm:w-auto sm:justify-end">
          <RowModel row={row} harness={harness} />
          <span className="flex h-9 items-center gap-3">
            <SegmentedControl
              aria-label={`Level for ${agent.name}`}
              value={row.shown}
              onValueChange={onPick}
              disabled={row.loading}
              options={levelOptions((level) => {
                const setting = dialSetting(harness, level, context);
                // A level whose tier has no model here cannot be picked.
                if (!setting) return { tooltip: noModelNote(context), disabled: true };
                return {
                  tooltip: (
                    <ModelTip
                      harness={harness}
                      model={setting.model}
                      effort={setting.effort}
                      note={level === RECOMMENDED ? "Recommended" : undefined}
                    />
                  ),
                };
              })}
            />
            {status ? (
              <StatusIcon tone={status.tone} label={status.label} />
            ) : (
              <LoadRetry onRetry={row.retry} />
            )}
          </span>
        </span>
      ) : (
        <span className="ml-auto text-xs text-muted-foreground">
          {(agent.harnessProvider && MANAGED_BY[agent.harnessProvider]) ?? "No harness reported"}
        </span>
      )}
    </li>
  );
}

/**
 * The model the row runs, or will run: the pick being saved, the stored
 * model, or Optimal's model (muted) when nothing is stored yet. The tooltip
 * names the exact id, effort, and price.
 */
function RowModel({ row, harness }: { row: Row; harness: DialHarness }) {
  const { context } = row;
  if (row.loading || row.loadFailed) {
    return <Skeleton className="h-4 w-32" />;
  }
  const upcoming =
    row.target ?? (row.notApplied ? dialSetting(harness, RECOMMENDED, context) : null);
  const model = upcoming?.model ?? row.model;
  const effort = upcoming ? upcoming.effort : row.effort || null;
  if (!model) return null;
  const custom = !upcoming && row.position === "custom";
  const note = custom
    ? "A custom model. Pick a level to replace it."
    : row.notApplied
      ? NOT_APPLIED
      : undefined;
  return (
    <Tooltip>
      <TooltipTrigger
        type="button"
        className={cn(
          "flex w-52 min-w-0 items-center gap-1.5 rounded-sm text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
          row.notApplied && "text-muted-foreground",
        )}
      >
        <ModelLabel model={model} className="min-w-0" />
        {effort ? (
          <span className="shrink-0 text-muted-foreground">
            {REASONING_EFFORT_LABEL[effort as ReasoningEffortLevel] ?? effort}
          </span>
        ) : null}
        {custom ? <SetupChip>Custom</SetupChip> : null}
      </TooltipTrigger>
      <TooltipContent className="max-w-80">
        <ModelTip harness={harness} model={model} effort={effort} note={note} />
      </TooltipContent>
    </Tooltip>
  );
}

/** The error icon of a row whose model did not load. A click loads it again. */
function LoadRetry({ onRetry }: { onRetry: () => void }) {
  return (
    <Tooltip>
      <TooltipTrigger
        type="button"
        onClick={onRetry}
        aria-label="Retry loading the model"
        className="inline-flex size-4 shrink-0 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
      >
        <AlertCircle className="size-4 text-status-error-strong" aria-hidden />
      </TooltipTrigger>
      <TooltipContent className="max-w-64">{LOAD_FAILED}</TooltipContent>
    </Tooltip>
  );
}
