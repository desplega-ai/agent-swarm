import Editor from "@monaco-editor/react";
import type { ColDef } from "ag-grid-community";
import {
  ArrowLeft,
  BarChart3,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Expand,
  LayoutDashboard,
  Maximize2,
  Minimize2,
  MoreHorizontal,
  Plus,
  RefreshCw,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import {
  useCreateMetric,
  useMetricDefinition,
  useMetricDefinitions,
  useMetricRun,
  useUpdateMetric,
} from "@/api/hooks/use-metric-definitions";
import type {
  MetricDefinition,
  MetricFormat,
  MetricListItem,
  MetricParam,
  MetricVariable,
  MetricVizColumn,
  MetricWidget,
} from "@/api/types";
import { SharedBarChart, SharedLineChart } from "@/components/shared/charts/nivo-charts";
import { CollapsibleDescription } from "@/components/shared/collapsible-description";
import { DataGrid } from "@/components/shared/data-grid";
import { EmptyState } from "@/components/shared/empty-state";
import { MetaItems } from "@/components/shared/meta-items";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PageHeader } from "@/components/ui/page-header";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useIsMobile } from "@/hooks/use-mobile";
import { cn, formatSmartTime } from "@/lib/utils";
import newMetricDefinition from "./new-metric-definition.json";

// The template of a new dashboard. Its SQL runs on both storage engines: $n
// placeholders, double-quoted camelCase columns, no engine-only functions.
// scripts/e2e/scenarios/metrics-starter-dashboard.ts runs it on both.
const NEW_METRIC_DEFINITION = newMetricDefinition as MetricDefinition;

function formatValue(value: unknown, format?: MetricFormat): string {
  if (value == null) return "-";
  const n = typeof value === "number" ? value : Number(value);
  if (format === "currency" && Number.isFinite(n)) {
    return new Intl.NumberFormat(undefined, {
      style: "currency",
      currency: "USD",
      maximumFractionDigits: 4,
    }).format(n);
  }
  if (format === "percent" && Number.isFinite(n)) return `${(n * 100).toFixed(1)}%`;
  if (format === "integer" && Number.isFinite(n)) {
    return new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 }).format(n);
  }
  if (format === "duration" && Number.isFinite(n)) {
    return `${n.toLocaleString(undefined, { maximumFractionDigits: 1 })} min`;
  }
  if (format === "number" && Number.isFinite(n)) {
    return n.toLocaleString(undefined, { maximumFractionDigits: 2 });
  }
  return String(value);
}

const NUMBER_COLUMN: ColDef<Record<string, unknown>> = {
  type: "numericColumn",
  cellClass: "ag-right-aligned-cell font-mono tabular-nums",
};

function inferColumns(rows: Record<string, unknown>[], columns?: MetricVizColumn[]) {
  return (
    columns ??
    Object.keys(rows[0] ?? {}).map((key) => ({
      key,
      label: key,
      format: undefined,
    }))
  );
}

function getDefaultVariableValue(variable: MetricVariable): MetricParam {
  if (variable.defaultValue !== undefined) return variable.defaultValue;
  return variable.options?.[0]?.value ?? "";
}

function readVariableValues(
  variables: MetricVariable[] | undefined,
  searchParams: URLSearchParams,
): Record<string, MetricParam> {
  const values: Record<string, MetricParam> = {};
  for (const variable of variables ?? []) {
    const raw = searchParams.get(`var_${variable.key}`);
    const fallback = getDefaultVariableValue(variable);
    if (raw == null) {
      values[variable.key] = fallback;
      continue;
    }
    values[variable.key] = variable.type === "number" ? Number(raw) : raw;
  }
  return values;
}

function variableParamValue(value: MetricParam): string {
  return value == null ? "" : String(value);
}

function variableParamEquals(left: MetricParam, right: MetricParam): boolean {
  return Object.is(left, right);
}

function normalizeSearchValue(value: string): string {
  return value.trim().toLowerCase();
}

function fuzzyScore(option: string, query: string): number {
  const normalizedOption = normalizeSearchValue(option);
  const normalizedQuery = normalizeSearchValue(query);
  if (!normalizedQuery) return 0;
  if (normalizedOption === normalizedQuery) return 1;
  if (normalizedOption.startsWith(normalizedQuery)) return 2;
  const substringIndex = normalizedOption.indexOf(normalizedQuery);
  if (substringIndex >= 0) return 10 + substringIndex;

  let optionIndex = 0;
  let gapPenalty = 0;
  for (const queryChar of normalizedQuery) {
    const nextIndex = normalizedOption.indexOf(queryChar, optionIndex);
    if (nextIndex < 0) return Number.POSITIVE_INFINITY;
    gapPenalty += nextIndex - optionIndex;
    optionIndex = nextIndex + 1;
  }
  return 100 + gapPenalty + normalizedOption.length;
}

function optionSearchText(option: { label: string; value: MetricParam }): string {
  return `${option.label} ${variableParamValue(option.value)}`;
}

function VariableOptionCombobox({
  id,
  variable,
  value,
  onChange,
}: {
  id: string;
  variable: MetricVariable;
  value: MetricParam;
  onChange: (value: MetricParam) => void;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const options = variable.options ?? [];
  const selectedOption = options.find((option) => variableParamEquals(option.value, value));
  const selectedLabel = selectedOption?.label ?? variableParamValue(value);
  const filteredOptions = useMemo(
    () =>
      options
        .map((option, index) => ({
          option,
          index,
          score: fuzzyScore(optionSearchText(option), search),
        }))
        .filter((item) => Number.isFinite(item.score))
        .sort((a, b) => a.score - b.score || a.index - b.index),
    [options, search],
  );

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setSearch("");
      }}
    >
      <PopoverTrigger asChild>
        <Button
          id={id}
          type="button"
          variant="outline"
          role="combobox"
          aria-expanded={open}
          className="h-9 w-[220px] justify-between px-3 font-normal"
        >
          <span className={cn("truncate", !selectedLabel && "text-muted-foreground")}>
            {selectedLabel || "Select an option"}
          </span>
          <ChevronDown className="ml-2 size-3.5 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-(--radix-popover-trigger-width) min-w-[220px] p-0">
        <Command shouldFilter={false}>
          <CommandInput placeholder="Search options..." value={search} onValueChange={setSearch} />
          <CommandList>
            <CommandEmpty>No options found.</CommandEmpty>
            <CommandGroup>
              {filteredOptions.map(({ option, index }) => {
                const selected = variableParamEquals(option.value, value);
                const displayLabel = option.label || "(Blank)";
                const displayValue = variableParamValue(option.value);
                // The raw value only helps to tell two options with one label apart.
                const sameLabel = options.filter((o) => o.label === option.label).length > 1;
                return (
                  <CommandItem
                    key={`${variable.key}-${index}-${displayValue}`}
                    value={`${variable.key}-${index}`}
                    onSelect={() => {
                      onChange(option.value);
                      setOpen(false);
                      setSearch("");
                    }}
                  >
                    <Check className={cn("size-4", selected ? "opacity-100" : "opacity-0")} />
                    <span className="truncate">{displayLabel}</span>
                    {sameLabel && displayValue && displayValue !== option.label && (
                      <span className="ml-auto truncate font-mono text-meta text-muted-foreground">
                        {displayValue}
                      </span>
                    )}
                  </CommandItem>
                );
              })}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

/** Rows a table shows before "Show all". */
const COLLAPSED_ROWS = 6;

/**
 * The rows of a widget. With `folded` (the data under a chart) nothing shows
 * until a click; a table widget opens on its first rows.
 */
function MetricTable({
  rows,
  columns,
  loading,
  paginationQueryKey,
  collapsedByDefault = true,
  folded = false,
}: {
  rows: Record<string, unknown>[];
  columns?: MetricVizColumn[];
  loading?: boolean;
  paginationQueryKey?: string;
  collapsedByDefault?: boolean;
  folded?: boolean;
}) {
  const [expanded, setExpanded] = useState(!collapsedByDefault);
  const hidden = folded && !expanded;
  const columnDefs = useMemo<ColDef<Record<string, unknown>>[]>(
    () =>
      inferColumns(rows, columns).map((column) => ({
        field: column.key,
        headerName: column.label ?? column.key,
        minWidth: 120,
        valueFormatter: (params) => formatValue(params.value, column.format),
        ...(column.format && NUMBER_COLUMN),
      })),
    [columns, rows],
  );

  return (
    <div className="space-y-2">
      {hidden ? null : (
        <div
          className={cn(
            "overflow-hidden",
            !expanded && rows.length > COLLAPSED_ROWS && "max-h-[260px]",
          )}
        >
          <DataGrid
            rowData={rows}
            columnDefs={columnDefs}
            loading={loading}
            emptyMessage="No data"
            pagination={expanded && rows.length > 20}
            paginationPageSize={20}
            domLayout="autoHeight"
            enableCellTextSelection
            // The widget card is the frame, so the grid draws none.
            className="[--ag-background-color:transparent]! [&_.ag-root-wrapper]:rounded-none! [&_.ag-root-wrapper]:border-0!"
            paginationQueryKey={paginationQueryKey}
          />
        </div>
      )}
      {(folded || rows.length > COLLAPSED_ROWS) && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="-ml-2 h-7 px-2 text-xs text-muted-foreground"
          aria-expanded={expanded}
          onClick={() => setExpanded((current) => !current)}
        >
          {expanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
          {folded
            ? expanded
              ? "Hide data"
              : "Show data"
            : expanded
              ? "Show less"
              : `Show all ${rows.length} rows`}
        </Button>
      )}
    </div>
  );
}

function MetricChart({
  rows,
  widget,
  height,
}: {
  rows: Record<string, unknown>[];
  widget: MetricWidget;
  height?: number;
}) {
  const xKey = widget.viz.x ?? Object.keys(rows[0] ?? {})[0] ?? "x";
  const yKey = widget.viz.y ?? Object.keys(rows[0] ?? {})[1] ?? "y";
  const seriesKeys = widget.viz.series && widget.viz.series.length > 0 ? widget.viz.series : [yKey];

  if (widget.viz.type === "line" || widget.viz.type === "multi-line") {
    return (
      <SharedLineChart
        data={rows}
        xKey={xKey}
        keys={seriesKeys}
        height={height}
        valueFormatter={(value) => formatValue(value, widget.viz.format)}
      />
    );
  }

  return (
    <SharedBarChart
      data={rows}
      indexBy={xKey}
      keys={seriesKeys}
      height={height}
      showLegend={seriesKeys.length > 1}
      valueFormatter={(value) => formatValue(value, widget.viz.format)}
    />
  );
}

function WidgetViz({
  widget,
  rows,
  loading,
  expanded = false,
}: {
  widget: MetricWidget;
  rows: Record<string, unknown>[];
  loading?: boolean;
  expanded?: boolean;
}) {
  if (rows.length === 0) {
    return <p className="py-8 text-center text-sm text-muted-foreground">No data</p>;
  }

  if (widget.viz.type === "stat") {
    const valueKey = widget.viz.value ?? Object.keys(rows[0] ?? {})[0] ?? "value";
    const labelKey = widget.viz.label;
    // Stat is the number itself, no nested bordered box.
    // The card title already names it; a label row only shows when it differs (labelKey).
    return (
      <div className="min-w-0">
        {labelKey ? (
          <div className="truncate text-xs text-muted-foreground">
            {String(rows[0]?.[labelKey] ?? widget.title)}
          </div>
        ) : null}
        <div className="truncate font-mono text-2xl tabular-nums sm:text-3xl">
          {formatValue(rows[0]?.[valueKey], widget.viz.format)}
        </div>
      </div>
    );
  }

  if (
    widget.viz.type === "line" ||
    widget.viz.type === "multi-line" ||
    widget.viz.type === "bar" ||
    widget.viz.type === "multi-bar"
  ) {
    return (
      <div className="space-y-2">
        <MetricChart rows={rows} widget={widget} height={expanded ? 460 : undefined} />
        <MetricTable
          folded
          rows={rows}
          columns={widget.viz.columns}
          loading={loading}
          paginationQueryKey={`metric${widget.id}`}
          collapsedByDefault={!expanded}
        />
      </div>
    );
  }

  return (
    <MetricTable
      rows={rows}
      columns={widget.viz.columns}
      loading={loading}
      paginationQueryKey={`metric${widget.id}`}
      collapsedByDefault={!expanded}
    />
  );
}

function widgetSpanClass(widget: MetricWidget): string {
  const colSpan = Math.min(Math.max(widget.colSpan ?? 1, 1), 4);
  const rowSpan = Math.min(Math.max(widget.rowSpan ?? 1, 1), 4);
  return cn(
    colSpan === 2 && "md:col-span-2",
    colSpan === 3 && "xl:col-span-3",
    colSpan === 4 && "2xl:col-span-4",
    rowSpan === 2 && "md:row-span-2",
    rowSpan === 3 && "xl:row-span-3",
    rowSpan === 4 && "2xl:row-span-4",
  );
}

function layoutGridClass(columns: number | undefined): string {
  const columnCount = Math.min(Math.max(columns ?? 2, 1), 4);
  return cn(
    // Rows size to content (charts/tables keep a min
    // height on their card); phones put stat widgets 3-up, everything else spans the row.
    "grid grid-cols-3 gap-3 sm:gap-4 auto-rows-auto",
    columnCount === 1 && "md:grid-cols-1",
    columnCount >= 2 && "md:grid-cols-2",
    columnCount >= 3 && "xl:grid-cols-3",
    columnCount >= 4 && "2xl:grid-cols-4",
  );
}

function WidgetCard({
  widget,
  rows,
  total,
  truncated,
  loading,
  onExpand,
}: {
  widget: MetricWidget;
  rows: Record<string, unknown>[];
  total?: number;
  truncated?: boolean;
  loading?: boolean;
  onExpand: () => void;
}) {
  if (widget.viz.type === "stat") {
    // Compact stat card: title + number, no footer or expand.
    return (
      <Card
        className={cn("h-full min-w-0 gap-1 px-3 py-3 sm:px-4", widgetSpanClass(widget))}
        title={widget.description ?? undefined}
      >
        <div className="truncate text-xs text-muted-foreground">{widget.title}</div>
        {loading && rows.length === 0 ? (
          <Skeleton className="h-8 w-16" />
        ) : (
          <WidgetViz widget={widget} rows={rows} loading={loading} />
        )}
      </Card>
    );
  }
  return (
    <Card
      className={cn(
        "col-span-3 h-full min-h-[280px] min-w-0 gap-4 py-5 md:col-span-1",
        widgetSpanClass(widget),
      )}
    >
      {/* Header grid column is width-bounded so titles truncate. */}
      <CardHeader className="min-w-0 grid-cols-[minmax(0,1fr)] px-5">
        <div className="flex min-w-0 items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <CardTitle className="truncate leading-snug" title={widget.title}>
              {widget.title}
            </CardTitle>
            {widget.description && (
              <CardDescription className="line-clamp-2 break-words">
                {widget.description}
              </CardDescription>
            )}
          </div>
          <Button
            variant="ghost"
            size="icon"
            className="-mt-1 -mr-1 size-7 shrink-0"
            onClick={onExpand}
            title="Expand"
            aria-label={`Expand ${widget.title}`}
          >
            <Expand className="size-3.5" />
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-3 px-5">
        {loading ? (
          <Skeleton className="h-[280px] w-full" />
        ) : (
          <WidgetViz widget={widget} rows={rows} loading={loading} />
        )}
        {truncated ? (
          <p className="text-xs text-muted-foreground">
            Shows the first {rows.length.toLocaleString()} of {(total ?? 0).toLocaleString()} rows.
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}

function VariableControls({
  variables,
  values,
  onChange,
}: {
  variables: MetricVariable[];
  values: Record<string, MetricParam>;
  onChange: (key: string, value: MetricParam) => void;
}) {
  if (variables.length === 0) return null;
  return (
    <div className="flex flex-wrap items-end gap-3">
      {variables.map((variable) => {
        const value =
          variable.key in values ? values[variable.key] : getDefaultVariableValue(variable);
        const label = variable.label ?? variable.key;
        const inputId = `metric-variable-${variable.key}`;
        if (variable.type === "select" && variable.options?.length) {
          return (
            <div key={variable.key} className="space-y-1.5">
              <Label htmlFor={inputId} className="text-xs">
                {label}
              </Label>
              <VariableOptionCombobox
                id={inputId}
                variable={variable}
                value={value}
                onChange={(next) => onChange(variable.key, next)}
              />
            </div>
          );
        }
        return (
          <div key={variable.key} className="space-y-1.5">
            <Label htmlFor={inputId} className="text-xs">
              {label}
            </Label>
            <Input
              id={inputId}
              className="w-[180px]"
              type={variable.type === "number" ? "number" : "text"}
              value={variableParamValue(value)}
              onChange={(event) =>
                onChange(
                  variable.key,
                  variable.type === "number" ? Number(event.target.value) : event.target.value,
                )
              }
            />
          </div>
        );
      })}
    </div>
  );
}

function MetricEditorDialog({
  metric,
  open,
  onOpenChange,
}: {
  metric?: MetricListItem;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const createMetric = useCreateMetric();
  const updateMetric = useUpdateMetric();
  const [title, setTitle] = useState("");
  const [slug, setSlug] = useState("");
  const [description, setDescription] = useState("");
  const [definitionText, setDefinitionText] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setTitle(metric?.title ?? "New dashboard");
    setSlug(metric?.slug ?? "");
    setDescription(metric?.description ?? "");
    setDefinitionText(JSON.stringify(metric?.definition ?? NEW_METRIC_DEFINITION, null, 2));
    setError(null);
  }, [metric, open]);

  async function handleSave() {
    setError(null);
    let definition: MetricDefinition;
    try {
      definition = JSON.parse(definitionText) as MetricDefinition;
    } catch (err) {
      setError(`The JSON is not valid. ${err instanceof Error ? err.message : ""}`.trim());
      return;
    }

    try {
      if (metric?.id) {
        await updateMetric.mutateAsync({
          id: metric.id,
          input: { title, slug: slug || undefined, description: description || null, definition },
        });
        toast.success("Dashboard updated");
      } else {
        await createMetric.mutateAsync({
          title,
          slug: slug || undefined,
          description: description || null,
          definition,
        });
        toast.success("Dashboard created");
      }
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the dashboard.");
    }
  }

  const pending = createMetric.isPending || updateMetric.isPending;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[92dvh] min-h-[78dvh] w-[calc(100vw-2rem)] max-w-[calc(100vw-2rem)] grid-rows-[auto_minmax(0,1fr)_auto] overflow-hidden sm:max-w-[92vw] lg:w-[92vw]">
        <DialogHeader>
          <DialogTitle>{metric ? "Edit dashboard" : "Create dashboard"}</DialogTitle>
          <DialogDescription>
            The JSON holds the widgets, their SQL queries and the filters.
          </DialogDescription>
        </DialogHeader>

        <div className="grid min-h-0 gap-4 md:grid-cols-[280px_1fr]">
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="metric-title">Dashboard name</Label>
              <Input
                id="metric-title"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="metric-slug">Slug</Label>
              <Input
                id="metric-slug"
                value={slug}
                onChange={(event) => setSlug(event.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="metric-description">Description</Label>
              <Input
                id="metric-description"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
              />
            </div>
            {error && (
              <div className="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">
                {error}
              </div>
            )}
          </div>

          <div className="min-h-[55dvh] overflow-hidden rounded-md border md:min-h-0">
            <Editor
              height="100%"
              defaultLanguage="json"
              value={definitionText}
              onChange={(value) => setDefinitionText(value ?? "")}
              options={{
                minimap: { enabled: false },
                wordWrap: "on",
                scrollBeyondLastLine: false,
                fontSize: 12,
                tabSize: 2,
              }}
            />
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={handleSave} disabled={pending || !title.trim()}>
            {pending ? "Saving..." : metric ? "Save dashboard" : "Create dashboard"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function MetricsListPage() {
  const { data, isLoading } = useMetricDefinitions({ fields: "full", limit: 100 });
  const metrics = data?.metrics ?? [];
  const [editorOpen, setEditorOpen] = useState(false);

  return (
    // Inner scroller only at lg+.
    <div className="space-y-4 lg:flex-1 lg:min-h-0 lg:overflow-y-auto">
      <PageHeader
        icon={BarChart3}
        title="Metrics"
        action={
          <Button size="sm" onClick={() => setEditorOpen(true)}>
            <Plus className="size-4" />
            Create dashboard
          </Button>
        }
      />

      {isLoading ? (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {Array.from({ length: 3 }).map((_, index) => (
            <Skeleton key={index} className="h-32 rounded-xl" />
          ))}
        </div>
      ) : metrics.length === 0 ? (
        <EmptyState
          icon={LayoutDashboard}
          title="No dashboards yet"
          description="A dashboard shows the results of SQL queries as numbers, charts and tables."
        />
      ) : (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {metrics.map((metric) => (
            <Link key={metric.id} to={`/usage/metrics/${metric.id}`} className="min-w-0">
              <Card className="h-full justify-between gap-3 py-5 transition-colors hover:bg-accent/40">
                {/* Bounded header column so title/description truncate and the icon stays visible. */}
                <CardHeader className="min-w-0 grid-cols-[minmax(0,1fr)] px-5">
                  <div className="flex min-w-0 items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <CardTitle className="truncate leading-snug">{metric.title}</CardTitle>
                      {metric.description ? (
                        <CardDescription className="line-clamp-2 break-words">
                          {metric.description}
                        </CardDescription>
                      ) : null}
                    </div>
                    <ChevronRight
                      aria-hidden
                      className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                    />
                  </div>
                </CardHeader>
                <CardContent className="px-5 text-xs text-muted-foreground">
                  Updated {formatSmartTime(metric.updatedAt)}
                </CardContent>
              </Card>
            </Link>
          ))}
        </div>
      )}

      <MetricEditorDialog open={editorOpen} onOpenChange={setEditorOpen} />
    </div>
  );
}

function MetricsDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { data: selected, isLoading } = useMetricDefinition(id);
  const tab = searchParams.get("tab") === "json" ? "json" : "dashboard";
  const fullMode = searchParams.get("mode") === "full";
  const expandedWidgetId = searchParams.get("widget");
  const variables = selected?.definition?.variables ?? [];
  const variableValues = useMemo(
    () => readVariableValues(variables, searchParams),
    [variables, searchParams],
  );
  const run = useMetricRun(selected?.id, selected?.definition?.refreshSeconds, variableValues);
  const resolvedVariables = run.data?.metric.definition.variables ?? variables;
  const controlValues = run.data?.variables ?? variableValues;
  const [editorOpen, setEditorOpen] = useState(false);
  const isMobile = useIsMobile();

  const widgetResults = run.data?.widgets ?? [];
  const widgetResultById = new Map(widgetResults.map((item) => [item.widget.id, item.result]));
  const expandedWidget = run.data?.metric.definition.widgets.find(
    (widget) => widget.id === expandedWidgetId,
  );
  const expandedResult = expandedWidget ? widgetResultById.get(expandedWidget.id) : undefined;

  function updateSearch(updates: Record<string, string | null>) {
    const next = new URLSearchParams(searchParams);
    for (const [key, value] of Object.entries(updates)) {
      if (value == null || value === "") next.delete(key);
      else next.set(key, value);
    }
    setSearchParams(next, { replace: false });
  }

  function setVariable(key: string, value: MetricParam) {
    const next = new URLSearchParams(searchParams);
    const queryKey = `var_${key}`;
    const queryValue = variableParamValue(value);
    const variable = variables.find((item) => item.key === key);
    if (queryValue === "" && variable?.type !== "select") {
      next.delete(queryKey);
    } else {
      next.set(queryKey, queryValue);
    }
    setSearchParams(next, { replace: false });
  }

  if (isLoading) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-16" />
        <Skeleton className="h-[420px]" />
      </div>
    );
  }

  if (!selected) {
    return (
      <div className="space-y-4">
        <p className="text-sm">This dashboard does not exist.</p>
        <Button variant="outline" onClick={() => navigate("/usage/metrics")}>
          Back to metrics
        </Button>
      </div>
    );
  }

  const content = (
    <Tabs
      value={tab}
      onValueChange={(next) => updateSearch({ tab: next === "dashboard" ? null : next })}
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b pb-3 max-sm:flex-nowrap">
        <TabsList>
          <TabsTrigger value="dashboard">Dashboard</TabsTrigger>
          <TabsTrigger value="json">JSON</TabsTrigger>
        </TabsList>
        {/* Phones: tabs + one overflow menu on a single row. */}
        {isMobile ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="outline"
                size="icon"
                className="size-8"
                aria-label="Dashboard actions"
              >
                <MoreHorizontal className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => run.refetch()} disabled={run.isFetching}>
                <RefreshCw className={cn("size-4", run.isFetching && "animate-spin")} />
                Refresh
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setEditorOpen(true)}>
                <Code2 className="size-4" />
                Edit JSON
              </DropdownMenuItem>
              {!fullMode && (
                <DropdownMenuItem onSelect={() => updateSearch({ mode: "full" })}>
                  <Maximize2 className="size-4" />
                  Full screen
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => run.refetch()}
              disabled={run.isFetching}
            >
              <RefreshCw className={cn("size-4", run.isFetching && "animate-spin")} />
              Refresh
            </Button>
            <Button variant="outline" size="sm" onClick={() => setEditorOpen(true)}>
              <Code2 className="size-4" />
              Edit JSON
            </Button>
            {!fullMode && (
              <Button variant="outline" size="sm" onClick={() => updateSearch({ mode: "full" })}>
                <Maximize2 className="size-4" />
                Full screen
              </Button>
            )}
          </div>
        )}
      </div>

      <TabsContent value="dashboard" className="mt-4 space-y-4">
        <VariableControls
          variables={resolvedVariables}
          values={controlValues}
          onChange={setVariable}
        />
        {run.isError ? (
          <div className="rounded-md border border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive">
            {run.error instanceof Error ? run.error.message : "Could not run the queries."}
          </div>
        ) : run.isLoading || !run.data ? (
          <div className="space-y-3">
            <Skeleton className="h-[280px] w-full" />
            <Skeleton className="h-28 w-full" />
          </div>
        ) : (
          <div className="space-y-4">
            <div className={layoutGridClass(run.data.metric.definition.layout?.columns)}>
              {run.data.metric.definition.widgets.map((widget) => {
                const result = widgetResultById.get(widget.id);
                return (
                  <WidgetCard
                    key={widget.id}
                    widget={widget}
                    rows={result?.rows ?? []}
                    total={result?.total}
                    truncated={result?.truncated}
                    // A refresh keeps the last result on screen.
                    loading={run.isFetching && !result}
                    onExpand={() => updateSearch({ widget: widget.id })}
                  />
                );
              })}
            </div>
            <MetaItems
              className="text-xs text-muted-foreground"
              items={[
                `Edited ${formatSmartTime(selected.updatedAt)}`,
                selected.definition.refreshSeconds
                  ? `Data refreshes every ${selected.definition.refreshSeconds} s`
                  : null,
              ]}
            />
          </div>
        )}
      </TabsContent>

      <TabsContent value="json" className="mt-4">
        <div className="overflow-hidden rounded-md border">
          <Editor
            height="640px"
            defaultLanguage="json"
            value={JSON.stringify(selected.definition, null, 2)}
            options={{ readOnly: true, minimap: { enabled: false }, wordWrap: "on", fontSize: 12 }}
          />
        </div>
      </TabsContent>
    </Tabs>
  );
  const expandedDialog = (
    <Dialog
      open={!!expandedWidget}
      onOpenChange={(open) => !open && updateSearch({ widget: null })}
    >
      <DialogContent className="max-h-[92dvh] min-h-[78dvh] w-[calc(100vw-2rem)] max-w-[calc(100vw-2rem)] grid-rows-[auto_minmax(0,1fr)] overflow-hidden sm:max-w-[92vw] lg:w-[92vw]">
        <DialogHeader>
          <DialogTitle>{expandedWidget?.title}</DialogTitle>
          <DialogDescription className={expandedWidget?.description ? undefined : "sr-only"}>
            {expandedWidget?.description ?? "The chart or table at full size."}
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 overflow-auto pr-1">
          {expandedWidget && (
            <WidgetViz
              widget={expandedWidget}
              rows={expandedResult?.rows ?? []}
              loading={run.isFetching && !expandedResult}
              expanded
            />
          )}
        </div>
      </DialogContent>
    </Dialog>
  );

  if (fullMode) {
    return (
      <div className="fixed inset-0 z-50 flex flex-col bg-background">
        <div className="flex items-center justify-between gap-3 border-b bg-card px-4 py-2">
          <div className="min-w-0 truncate text-sm font-medium">{selected.title}</div>
          <Button variant="outline" size="sm" onClick={() => updateSearch({ mode: null })}>
            <Minimize2 className="size-3.5" />
            Exit full screen
          </Button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto p-4">{content}</div>
        {expandedDialog}
        <MetricEditorDialog metric={selected} open={editorOpen} onOpenChange={setEditorOpen} />
      </div>
    );
  }

  return (
    // Inner scroller only at lg+.
    <div className="space-y-4 lg:flex-1 lg:min-h-0 lg:overflow-y-auto">
      {isMobile ? (
        // Phones: description clamped to 2 lines with
        // "Show more"; Back becomes an icon (the breadcrumb already says Metrics).
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <CollapsibleDescription
              text={selected.description ?? ""}
              textClassName="text-muted-foreground"
              collapsedClassName="line-clamp-2"
            />
          </div>
          <Button asChild variant="outline" size="icon" className="size-8 shrink-0">
            <Link to="/usage/metrics" aria-label="Back to metrics">
              <ArrowLeft className="size-4" />
            </Link>
          </Button>
        </div>
      ) : (
        <PageHeader
          icon={LayoutDashboard}
          title={selected.title}
          description={selected.description}
          action={
            <Button asChild variant="outline">
              <Link to="/usage/metrics">Back to metrics</Link>
            </Button>
          }
        />
      )}
      {content}
      {expandedDialog}
      <MetricEditorDialog metric={selected} open={editorOpen} onOpenChange={setEditorOpen} />
    </div>
  );
}

export default function MetricsPage() {
  const { id } = useParams<{ id: string }>();
  return id ? <MetricsDetailPage /> : <MetricsListPage />;
}
