import {
  BaseEdge,
  EdgeLabelRenderer,
  type EdgeProps,
  getBezierPath,
  Handle,
  type NodeProps,
  Position,
} from "@xyflow/react";
import {
  Ban,
  Check,
  CircleCheck,
  CircleDot,
  CircleX,
  Clock,
  FileChartColumn,
  Send,
  Siren,
  Sparkles,
  Split,
  Terminal,
  X,
} from "lucide-react";
import { BrandLogo } from "@/components/shared/brand-logo";
import { cn } from "@/lib/utils";
import type {
  EdgeTone,
  EventNodeSpec,
  ExampleMetric,
  PackageNodeSpec,
  ResultNodeSpec,
} from "./example-data";
import type { MarketplacePackage } from "./marketplace-data";
import { PackageIcon } from "./package-visuals";

export type LayoutDirection = "LR" | "TB";

export interface EventFlowNodeData extends Record<string, unknown> {
  spec: EventNodeSpec;
  direction: LayoutDirection;
  expanded: boolean;
  hasTarget: boolean;
  hasSource: boolean;
}

export interface PackageFlowNodeData extends Record<string, unknown> {
  spec: PackageNodeSpec;
  pkg: MarketplacePackage;
  direction: LayoutDirection;
  expanded: boolean;
  hasTarget: boolean;
  hasSource: boolean;
}

export interface ResultFlowNodeData extends Record<string, unknown> {
  spec: ResultNodeSpec;
  direction: LayoutDirection;
  expanded: boolean;
  hasTarget: boolean;
  hasSource: boolean;
}

export interface ExampleEdgeData extends Record<string, unknown> {
  tone: EdgeTone;
  label?: string;
}

const MICRO_LABEL =
  "font-mono text-[10px] font-bold uppercase tracking-[0.07em] text-muted-foreground";

/** Hidden handles let edges connect flush against card borders without visible dots. */
const HIDDEN_HANDLE = "pointer-events-none !size-1 !min-h-0 !min-w-0 !border-0 opacity-0";

function handles(direction: LayoutDirection, hasTarget: boolean, hasSource: boolean) {
  const targetPos = direction === "LR" ? Position.Left : Position.Top;
  const sourcePos = direction === "LR" ? Position.Right : Position.Bottom;
  return (
    <>
      {hasTarget ? <Handle type="target" position={targetPos} className={HIDDEN_HANDLE} /> : null}
      {hasSource ? <Handle type="source" position={sourcePos} className={HIDDEN_HANDLE} /> : null}
    </>
  );
}

function DetailLine({ text, className }: { text?: string; className?: string }) {
  if (!text) return null;
  return (
    <p
      className={cn(
        "mt-1.5 border-t border-border/70 pt-1 font-mono text-[10px] leading-4 text-muted-foreground",
        className,
      )}
    >
      {text}
    </p>
  );
}

function MetricChip({ metric }: { metric: ExampleMetric }) {
  const dot =
    metric.tone === "ok"
      ? "bg-status-success"
      : metric.tone === "error"
        ? "bg-status-error"
        : "bg-status-neutral";
  const text =
    metric.tone === "ok"
      ? "text-status-success-strong"
      : metric.tone === "error"
        ? "text-status-error-strong"
        : "text-muted-foreground";
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-md border border-border bg-surface px-1.5 py-0.5 font-mono text-[10px] font-medium whitespace-nowrap",
        text,
      )}
    >
      <span aria-hidden="true" className={cn("size-1.5 rounded-full", dot)} />
      {metric.label}
    </span>
  );
}

export function EventNode({ data }: NodeProps) {
  const { spec, direction, expanded, hasTarget, hasSource } = data as unknown as EventFlowNodeData;
  const widthClass = expanded ? "w-fit max-w-[264px]" : "w-fit max-w-[224px]";
  const detail = expanded ? spec.detail : undefined;

  if (spec.eventKind === "slack") {
    return (
      <div className={cn("relative flex flex-col gap-1", widthClass)}>
        {handles(direction, hasTarget, hasSource)}
        <div className="flex items-center gap-1.5 px-0.5">
          <BrandLogo src="/integration-logos/slack.svg" className="size-3 text-muted-foreground" />
          <span className={cn(MICRO_LABEL, "whitespace-nowrap")}>{spec.header}</span>
          {spec.meta ? (
            <span className="truncate font-mono text-[10px] text-muted-foreground/75">
              · {spec.meta}
            </span>
          ) : null}
        </div>
        <div className="rounded-2xl rounded-tl-sm border border-border bg-card px-3 py-2 shadow-xs">
          <p className="text-[13px] font-medium leading-5 text-foreground">{spec.body}</p>
          <DetailLine text={detail} />
        </div>
      </div>
    );
  }

  if (spec.eventKind === "github") {
    return (
      <div
        className={cn(
          "relative overflow-hidden rounded-lg border border-border bg-card shadow-xs",
          widthClass,
        )}
      >
        {handles(direction, hasTarget, hasSource)}
        <div className="flex items-center gap-1.5 border-b border-border bg-muted/60 px-2.5 py-1.5">
          <BrandLogo
            src="/integration-logos/github.svg"
            className="size-3.5 shrink-0 text-foreground"
          />
          <span className="truncate font-mono text-[11px] font-medium text-foreground">
            {spec.header}
          </span>
          {spec.meta ? (
            <span className="ml-auto shrink-0 pl-2 text-[10px] text-muted-foreground">
              {spec.meta}
            </span>
          ) : null}
        </div>
        <div className="px-2.5 py-2">
          <p className="text-[13px] leading-5 text-foreground">{spec.body}</p>
          <DetailLine text={detail} />
        </div>
      </div>
    );
  }

  if (spec.eventKind === "schedule") {
    return (
      <div
        className={cn(
          "relative flex flex-col rounded-lg border border-border bg-card p-2.5 shadow-xs",
          widthClass,
        )}
      >
        {handles(direction, hasTarget, hasSource)}
        <div className="flex items-center gap-2.5">
          <div className="flex shrink-0 flex-col items-center justify-center rounded-md border border-border bg-muted/60 px-2 py-1.5 text-center">
            <Clock aria-hidden="true" className="size-3.5 text-primary" />
            <span className="mt-0.5 font-mono text-[10px] font-bold leading-none text-foreground">
              {spec.meta ?? "UTC"}
            </span>
          </div>
          <div className="min-w-0">
            <p className={MICRO_LABEL}>{spec.header}</p>
            <p className="mt-0.5 text-[12px] leading-4 text-foreground">{spec.body}</p>
          </div>
        </div>
        <DetailLine text={detail} />
      </div>
    );
  }

  if (spec.eventKind === "tool") {
    return (
      <div
        className={cn(
          "relative overflow-hidden rounded-lg border border-border bg-card shadow-xs",
          widthClass,
        )}
      >
        {handles(direction, hasTarget, hasSource)}
        <div className="flex items-center gap-1.5 border-b border-border bg-muted/50 px-2.5 py-1.5">
          <Terminal aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
          <span className="truncate font-mono text-[11px] font-semibold text-foreground">
            {spec.header}
          </span>
          {spec.meta ? (
            <span className="ml-auto shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground">
              {spec.meta}
            </span>
          ) : null}
        </div>
        <div className="flex flex-col gap-1 px-2.5 py-2">
          {spec.code ? (
            <code className="block truncate rounded bg-muted/70 px-1.5 py-0.5 font-mono text-[11px] leading-4 text-foreground">
              {spec.code}
            </code>
          ) : null}
          <p className="text-xs leading-4 text-muted-foreground">{spec.body}</p>
          <DetailLine text={detail} />
        </div>
      </div>
    );
  }

  // Task card
  const taskRail =
    spec.taskState === "failed"
      ? "border-l-status-error"
      : spec.taskState === "completed"
        ? "border-l-status-success"
        : "border-l-status-active";
  const TaskIcon =
    spec.taskState === "failed"
      ? CircleX
      : spec.taskState === "completed"
        ? CircleCheck
        : CircleDot;
  const taskIconTone =
    spec.taskState === "failed"
      ? "text-status-error-strong"
      : spec.taskState === "completed"
        ? "text-status-success-strong"
        : "text-status-active-strong";

  return (
    <div
      className={cn(
        "relative rounded-lg border border-border border-l-[3px] bg-card px-2.5 py-2 shadow-xs",
        taskRail,
        widthClass,
      )}
    >
      {handles(direction, hasTarget, hasSource)}
      <div className="flex items-center gap-1.5">
        <TaskIcon aria-hidden="true" className={cn("size-3.5 shrink-0", taskIconTone)} />
        <span className={cn(MICRO_LABEL, "whitespace-nowrap")}>{spec.header}</span>
        {spec.origin === "slack" ? (
          <BrandLogo
            src="/integration-logos/slack.svg"
            className="ml-auto size-3 shrink-0 text-muted-foreground"
          />
        ) : spec.meta ? (
          <span className="ml-auto shrink-0 pl-2 font-mono text-[10px] text-muted-foreground">
            {spec.meta}
          </span>
        ) : null}
      </div>
      <p className="mt-1 text-[13px] font-medium leading-5 text-foreground">{spec.body}</p>
      <DetailLine text={detail} />
    </div>
  );
}

export function PackageNode({ data }: NodeProps) {
  const { spec, pkg, direction, expanded, hasTarget, hasSource } =
    data as unknown as PackageFlowNodeData;
  const detail = expanded ? spec.detail : undefined;

  return (
    <div
      className={cn(
        "relative flex w-fit flex-col items-center gap-1.5 rounded-xl border border-border bg-card px-3 py-2.5 text-center shadow-xs",
        expanded ? "min-w-[136px] max-w-[228px]" : "min-w-[116px] max-w-[144px]",
      )}
    >
      {handles(direction, hasTarget, hasSource)}
      <PackageIcon pkg={pkg} size="md" />
      <div className="min-w-0 max-w-full">
        <p className="line-clamp-2 text-xs font-semibold leading-4 text-foreground">{pkg.title}</p>
        <p className="mt-0.5 font-mono text-[10px] uppercase tracking-[0.06em] text-muted-foreground">
          {spec.verb}
        </p>
        <DetailLine text={detail} className="text-center" />
      </div>
    </div>
  );
}

export function ResultNode({ data }: NodeProps) {
  const { spec, direction, expanded, hasTarget, hasSource } = data as unknown as ResultFlowNodeData;
  const widthClass = expanded ? "w-fit max-w-[268px]" : "w-fit max-w-[228px]";
  const detail = expanded ? spec.detail : undefined;

  if (spec.resultKind === "refused") {
    return (
      <div
        className={cn(
          "relative rounded-lg border border-dashed border-status-error/55 bg-status-error/8 px-2.5 py-2",
          widthClass,
        )}
      >
        {handles(direction, hasTarget, hasSource)}
        <div className="flex items-center gap-1.5">
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-status-error/15 px-2 py-0.5 font-mono text-[10px] font-bold uppercase tracking-[0.06em] text-status-error-strong">
            <Ban aria-hidden="true" className="size-2.5" />
            {spec.badge}
          </span>
          {spec.preview ? (
            <span className="truncate font-mono text-[11px] text-muted-foreground/70 line-through">
              {spec.preview}
            </span>
          ) : null}
        </div>
        <p className="mt-1.5 text-[12px] leading-4 text-foreground">{spec.body}</p>
        <DetailLine text={detail} className="border-status-error/25" />
      </div>
    );
  }

  if (spec.resultKind === "modified") {
    return (
      <div
        className={cn(
          "relative rounded-lg border border-status-success/45 bg-card px-2.5 py-2 shadow-xs",
          widthClass,
        )}
      >
        {handles(direction, hasTarget, hasSource)}
        <div className="flex items-center gap-1.5">
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-status-success/15 px-2 py-0.5 font-mono text-[10px] font-bold uppercase tracking-[0.06em] text-status-success-strong">
            <Check aria-hidden="true" className="size-2.5" strokeWidth={2.5} />
            {spec.badge}
          </span>
        </div>
        {spec.preview ? (
          <p className="mt-1 truncate text-xs text-muted-foreground">{spec.preview}</p>
        ) : null}
        {spec.diff ? (
          <div className="mt-1 inline-flex max-w-full items-center rounded-md border border-status-success/35 bg-status-success/10 px-1.5 py-0.5 font-mono text-[11px] font-medium text-status-success-strong">
            <span className="truncate">{spec.diff}</span>
          </div>
        ) : null}
        <p className="mt-1 text-xs leading-4 text-muted-foreground">{spec.body}</p>
        <DetailLine text={detail} />
      </div>
    );
  }

  if (spec.resultKind === "report") {
    return (
      <div
        className={cn(
          "relative rounded-lg border border-status-info/40 bg-card px-2.5 py-2 shadow-xs",
          widthClass,
        )}
      >
        {handles(direction, hasTarget, hasSource)}
        <div className="flex items-center gap-1.5">
          <FileChartColumn
            aria-hidden="true"
            className="size-3.5 shrink-0 text-status-info-strong"
          />
          <span className="font-mono text-[10px] font-bold uppercase tracking-[0.07em] text-status-info-strong">
            {spec.badge}
          </span>
          {spec.tag === "Slack" ? (
            <span className="ml-auto inline-flex shrink-0 items-center gap-1 pl-2 font-mono text-[10px] text-muted-foreground">
              <BrandLogo src="/integration-logos/slack.svg" className="size-2.5" />
              Slack
            </span>
          ) : null}
        </div>
        {spec.metrics && spec.metrics.length > 0 ? (
          <div className="mt-1.5 flex flex-wrap gap-1">
            {spec.metrics.map((metric) => (
              <MetricChip key={metric.label} metric={metric} />
            ))}
          </div>
        ) : null}
        <p className="mt-1.5 text-xs leading-4 text-muted-foreground">{spec.body}</p>
        <DetailLine text={detail} />
      </div>
    );
  }

  if (spec.resultKind === "incident") {
    return (
      <div
        className={cn(
          "relative rounded-lg border border-status-info/40 bg-card px-2.5 py-2 shadow-xs",
          widthClass,
        )}
      >
        {handles(direction, hasTarget, hasSource)}
        <div className="flex items-center gap-1.5">
          <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-status-active/20 px-1.5 py-0.5 font-mono text-[10px] font-bold text-status-active-strong">
            <Siren aria-hidden="true" className="size-3" />
            {spec.badge}
          </span>
          {spec.tag ? (
            <span className="shrink-0 rounded-md border border-border bg-muted/60 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
              {spec.tag}
            </span>
          ) : null}
        </div>
        <p className="mt-1.5 text-[12px] leading-4 text-foreground">{spec.body}</p>
        <DetailLine text={detail} />
      </div>
    );
  }

  if (spec.resultKind === "message") {
    return (
      <div
        className={cn(
          "relative rounded-lg border border-status-info/40 bg-card px-2.5 py-2 shadow-xs",
          widthClass,
        )}
      >
        {handles(direction, hasTarget, hasSource)}
        <div className="flex items-center gap-1.5">
          <BrandLogo
            src="/integration-logos/slack.svg"
            className="size-3 shrink-0 text-status-info-strong"
          />
          <span className="truncate font-mono text-[11px] font-semibold text-foreground">
            {spec.badge}
          </span>
          <span className="ml-auto shrink-0 pl-2 font-mono text-[10px] uppercase tracking-[0.06em] text-status-info-strong">
            Posted
          </span>
        </div>
        <p className="mt-1.5 text-[12px] leading-4 text-foreground">{spec.body}</p>
        <DetailLine text={detail} />
      </div>
    );
  }

  if (spec.resultKind === "comment") {
    return (
      <div
        className={cn(
          "relative rounded-lg border border-status-info/40 bg-card px-2.5 py-2 shadow-xs",
          widthClass,
        )}
      >
        {handles(direction, hasTarget, hasSource)}
        <div className="flex items-center gap-1.5">
          <BrandLogo
            src="/integration-logos/github.svg"
            className="size-3.5 shrink-0 text-foreground"
          />
          <span className="truncate font-mono text-[11px] font-semibold text-foreground">
            {spec.badge}
          </span>
          {spec.tag ? (
            <span className="ml-auto shrink-0 rounded-full bg-status-info/15 px-1.5 py-0.5 font-mono text-[10px] font-medium text-status-info-strong">
              {spec.tag}
            </span>
          ) : null}
        </div>
        <p className="mt-1.5 text-[12px] leading-4 text-foreground">{spec.body}</p>
        <DetailLine text={detail} />
      </div>
    );
  }

  if (spec.resultKind === "routed") {
    return (
      <div
        className={cn(
          "relative rounded-lg border border-status-info/40 bg-card px-2.5 py-2 shadow-xs",
          widthClass,
        )}
      >
        {handles(direction, hasTarget, hasSource)}
        <div className="flex items-center gap-1.5">
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-status-info/15 px-2 py-0.5 font-mono text-[10px] font-bold uppercase tracking-[0.06em] text-status-info-strong">
            <Split aria-hidden="true" className="size-2.5" />
            {spec.badge}
          </span>
          {spec.tag ? (
            <span className="truncate font-mono text-[11px] font-semibold text-foreground">
              {spec.tag}
            </span>
          ) : null}
        </div>
        <p className="mt-1.5 text-[12px] leading-4 text-foreground">{spec.body}</p>
        <DetailLine text={detail} />
      </div>
    );
  }

  // Generic created item card
  const FallbackIcon = spec.tone === "done" ? Sparkles : Send;
  const borderClass =
    spec.tone === "allowed" ? "border-status-success/45" : "border-status-info/40";
  const accentClass =
    spec.tone === "allowed" ? "text-status-success-strong" : "text-status-info-strong";

  return (
    <div
      className={cn(
        "relative rounded-lg border bg-card px-2.5 py-2 shadow-xs",
        borderClass,
        widthClass,
      )}
    >
      {handles(direction, hasTarget, hasSource)}
      <div className="flex items-center gap-1.5">
        <FallbackIcon aria-hidden="true" className={cn("size-3.5 shrink-0", accentClass)} />
        <span
          className={cn("font-mono text-[10px] font-bold uppercase tracking-[0.07em]", accentClass)}
        >
          {spec.badge}
        </span>
        {spec.tag ? (
          <span className="ml-auto shrink-0 rounded-md border border-border bg-muted/60 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
            {spec.tag}
          </span>
        ) : null}
      </div>
      <p className="mt-1.5 text-[12px] leading-4 text-foreground">{spec.body}</p>
      <DetailLine text={detail} />
    </div>
  );
}

/** Directional edge with midpoint marks for blocked (red X), allowed (green check), or labels. */
export function ExampleEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  style,
  markerEnd,
  data,
}: EdgeProps) {
  const edgeData = (data ?? { tone: "incoming" }) as unknown as ExampleEdgeData;
  const [edgePath, labelX, labelY] = getBezierPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition,
  });

  const isBlocked = edgeData.tone === "blocked";
  const isAllowed = edgeData.tone === "allowed";
  const label = edgeData.label;
  const showBadge = isBlocked || isAllowed || Boolean(label);

  return (
    <>
      <BaseEdge id={id} path={edgePath} markerEnd={markerEnd} style={style} />
      {showBadge ? (
        <EdgeLabelRenderer>
          <div
            aria-hidden="true"
            className="nodrag nopan pointer-events-none absolute select-none"
            style={{
              transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
            }}
          >
            {isBlocked && label ? (
              <span className="inline-flex items-center gap-1 rounded-full border border-status-error/60 bg-card px-1.5 py-0.5 font-mono text-[9px] font-semibold text-status-error-strong shadow-xs">
                <X className="size-2.5" strokeWidth={2.5} />
                {label}
              </span>
            ) : isBlocked ? (
              <span className="flex size-5 items-center justify-center rounded-full border border-status-error/60 bg-card text-status-error-strong shadow-xs">
                <X className="size-3" strokeWidth={2.5} />
              </span>
            ) : isAllowed && label ? (
              <span className="inline-flex items-center gap-1 rounded-full border border-status-success/60 bg-card px-1.5 py-0.5 font-mono text-[9px] font-semibold text-status-success-strong shadow-xs">
                <Check className="size-2.5" strokeWidth={2.75} />
                {label}
              </span>
            ) : isAllowed ? (
              <span className="flex size-4 items-center justify-center rounded-full border border-status-success/60 bg-card text-status-success-strong shadow-xs">
                <Check className="size-2.5" strokeWidth={2.75} />
              </span>
            ) : (
              <span className="rounded-full border border-border bg-card px-1.5 py-0.5 font-mono text-[9px] font-medium text-muted-foreground shadow-xs">
                {label}
              </span>
            )}
          </div>
        </EdgeLabelRenderer>
      ) : null}
    </>
  );
}
