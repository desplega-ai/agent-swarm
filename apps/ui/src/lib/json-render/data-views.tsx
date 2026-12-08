/**
 * Catalog `DateRange` (a preset range filter written to `/ui/<id>/from|to`)
 * and `Timeline` (a vertical event list grouped by day).
 */

import { getByPath } from "@json-render/core";
import { useStateStore } from "@json-render/react";
import { CalendarRange, History } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { EmptyState } from "@/components/shared/empty-state";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import type { BadgeTone, DateRangeProps, TimelineProps } from "./catalog";
import {
  DATE_RANGE_LABELS,
  DATE_RANGE_PRESETS,
  type DateRangePreset,
  groupTimeline,
  presetRange,
  validCustomRange,
} from "./data-views-model";
import { CatalogIcon } from "./icons";
import { useJsonRenderThemeAttr } from "./theme-scope";

// ─── DateRange ──────────────────────────────────────────────────────────────

export function DateRangeComponent({ props }: { props: DateRangeProps }) {
  const { state, get, set } = useStateStore();
  const themeAttr = useJsonRenderThemeAttr();
  const base = `/ui/${props.id}`;
  const presets = (props.presets ?? DATE_RANGE_PRESETS) as readonly DateRangePreset[];
  const initial = props.defaultPreset ?? presets[0] ?? "30d";
  const storedPreset = getByPath(state, `${base}/preset`);
  const active = (typeof storedPreset === "string" ? storedPreset : initial) as DateRangePreset;
  const from = getByPath(state, `${base}/from`);
  const to = getByPath(state, `${base}/to`);

  const apply = (preset: DateRangePreset, range?: { from: string; to: string }) => {
    const next = range ?? (preset === "custom" ? null : presetRange(preset));
    if (!next) return;
    set(`${base}/from`, next.from);
    set(`${base}/to`, next.to);
    set(`${base}/preset`, preset);
  };

  // First load: write the default range unless the state already holds one
  // (a remount, or a page that seeded it).
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once per id
  useEffect(() => {
    if (get(`${base}/from`) !== undefined && get(`${base}/to`) !== undefined) return;
    const preset = initial === "custom" ? "30d" : initial;
    apply(preset, presetRange(preset));
  }, [base]);

  const [draft, setDraft] = useState<{ from: string; to: string }>({ from: "", to: "" });
  const [open, setOpen] = useState(false);
  const draftValid = validCustomRange(draft.from, draft.to);

  return (
    <div className="flex flex-col gap-1.5" data-testid="json-render-date-range">
      {props.label ? (
        <span className="text-sm font-medium text-foreground">{props.label}</span>
      ) : null}
      <fieldset
        aria-label={props.label ?? "Date range"}
        className="m-0 flex flex-wrap gap-1 border-0 p-0"
      >
        {presets.map((preset) =>
          preset === "custom" ? (
            <Popover
              key={preset}
              open={open}
              onOpenChange={(next) => {
                // shortcut: no day-picker dependency; add react-day-picker when someone needs a calendar range.
                if (next) {
                  setDraft({
                    from: typeof from === "string" ? from : "",
                    to: typeof to === "string" ? to : "",
                  });
                }
                setOpen(next);
              }}
            >
              <PopoverTrigger asChild>
                <Button
                  size="sm"
                  variant={active === "custom" ? "secondary" : "ghost"}
                  aria-pressed={active === "custom"}
                  data-preset={preset}
                >
                  <CalendarRange />
                  {active === "custom" && typeof from === "string" && typeof to === "string"
                    ? `${from} – ${to}`
                    : DATE_RANGE_LABELS.custom}
                </Button>
              </PopoverTrigger>
              <PopoverContent {...themeAttr} align="start" className="flex w-64 flex-col gap-3">
                <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                  From
                  <Input
                    type="date"
                    value={draft.from}
                    max={draft.to || undefined}
                    onChange={(event) => setDraft({ ...draft, from: event.target.value })}
                  />
                </label>
                <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                  To
                  <Input
                    type="date"
                    value={draft.to}
                    min={draft.from || undefined}
                    onChange={(event) => setDraft({ ...draft, to: event.target.value })}
                  />
                </label>
                <Button
                  size="sm"
                  disabled={!draftValid}
                  onClick={() => {
                    apply("custom", draft);
                    setOpen(false);
                  }}
                >
                  Apply
                </Button>
              </PopoverContent>
            </Popover>
          ) : (
            <Button
              key={preset}
              size="sm"
              variant={active === preset ? "secondary" : "ghost"}
              aria-pressed={active === preset}
              data-preset={preset}
              onClick={() => apply(preset)}
            >
              {DATE_RANGE_LABELS[preset]}
            </Button>
          ),
        )}
      </fieldset>
    </div>
  );
}

// ─── Timeline ───────────────────────────────────────────────────────────────

const toneDot: Record<BadgeTone, string> = {
  neutral: "bg-status-neutral",
  success: "bg-status-success",
  active: "bg-status-active",
  error: "bg-status-error",
  info: "bg-status-info",
  pending: "bg-status-pending",
  warning: "bg-status-warning",
  paused: "bg-status-paused",
};

function text(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

/**
 * `renderStatus` draws the status pill (the dashboard's chip lives with the
 * other cell renderers); `onSelect` runs the chain with `$row` / `$rowIndex`.
 */
export function TimelineView({
  props,
  onSelect,
  renderStatus,
}: {
  props: TimelineProps;
  onSelect: (row: Record<string, unknown>, index: number) => void;
  renderStatus: (value: string, tones: TimelineProps["tones"]) => ReactNode;
}) {
  const rows = Array.isArray(props.data) ? props.data : [];
  const days = useMemo(() => groupTimeline(rows, props.timeField), [rows, props.timeField]);
  const clickable = Array.isArray(props.onSelect) && props.onSelect.length > 0;

  if (props.loading && days.length === 0) {
    return (
      <div className="flex flex-col gap-3" data-testid="json-render-timeline">
        {[0, 1, 2].map((key) => (
          <Skeleton key={key} className="h-12 w-full" />
        ))}
      </div>
    );
  }
  if (days.length === 0) {
    return (
      <div data-testid="json-render-timeline">
        <EmptyState compact icon={History} title={props.emptyMessage ?? "No events yet"} />
      </div>
    );
  }

  // Activity-log layout: a day header with its event count, then one row per
  // event with the time in a fixed left column, a dot on a per-day rail, the
  // title taking the full width and the status at the right edge.
  return (
    // A container: in a narrow pane (under 384px) the status pill moves under the
    // title, so the title keeps the row's width.
    <div className="@container flex flex-col gap-3" data-testid="json-render-timeline">
      {days.map((day) => (
        <section key={day.key} aria-label={day.label} data-testid="json-render-timeline-day">
          <h4 className="mb-1 flex items-center gap-2 text-xs font-medium text-muted-foreground">
            <span className="text-foreground">{day.label}</span>
            <span className="h-px flex-1 bg-border" aria-hidden />
            <span className="tabular-nums">
              {day.entries.length} {day.entries.length === 1 ? "event" : "events"}
            </span>
          </h4>
          {/* The rail runs through the dot column (px-1 + w-16 + gap-2 + half of w-4 = 21 units). */}
          <ol className="relative flex flex-col before:absolute before:top-3 before:bottom-3 before:left-21 before:w-px before:bg-border">
            {day.entries.map(({ row, index, ms }) => {
              const status = props.statusField ? text(row[props.statusField]) : "";
              const tone = (props.tones?.[status] ?? "neutral") as BadgeTone;
              const description = props.descriptionField ? text(row[props.descriptionField]) : "";
              const body = (
                <>
                  <time
                    dateTime={new Date(ms).toISOString()}
                    className="w-16 shrink-0 pt-px text-xs whitespace-nowrap text-muted-foreground tabular-nums"
                  >
                    {new Date(ms).toLocaleTimeString(undefined, {
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                  </time>
                  <span aria-hidden className="relative flex w-4 shrink-0 justify-center pt-1.5">
                    {props.icon ? (
                      <span className="-mt-0.5 flex size-4 items-center justify-center rounded-full bg-background">
                        <CatalogIcon name={props.icon} size="sm" className="size-3" />
                      </span>
                    ) : (
                      <span
                        title={status || undefined}
                        className={cn("size-2 rounded-full ring-2 ring-background", toneDot[tone])}
                      />
                    )}
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-sm">{text(row[props.titleField])}</span>
                    {status || description ? (
                      <span className="flex min-w-0 items-center gap-1.5">
                        {/* Narrow pane: the pill moves under the title, still visible, so a
                            custom icon or a missing tone never leaves events indistinguishable. */}
                        {status ? (
                          <span className="inline-flex shrink-0 @sm:hidden">
                            {renderStatus(status, props.tones)}
                          </span>
                        ) : null}
                        {description ? (
                          <span
                            className="truncate text-xs text-muted-foreground"
                            title={description}
                          >
                            {description}
                          </span>
                        ) : null}
                      </span>
                    ) : null}
                  </span>
                  {status ? (
                    <span className="hidden shrink-0 self-start @sm:inline-flex">
                      {renderStatus(status, props.tones)}
                    </span>
                  ) : null}
                </>
              );
              const rowClass = "flex w-full min-w-0 items-start gap-2 rounded-md px-1 py-1.5";
              return (
                <li
                  key={`${day.key}-${index}`}
                  className="relative"
                  data-testid="json-render-timeline-event"
                >
                  {clickable ? (
                    <button
                      type="button"
                      onClick={() => onSelect(row, index)}
                      className={cn(
                        rowClass,
                        "text-left hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:outline-none",
                      )}
                    >
                      {body}
                    </button>
                  ) : (
                    <div className={rowClass}>{body}</div>
                  )}
                </li>
              );
            })}
          </ol>
        </section>
      ))}
    </div>
  );
}
