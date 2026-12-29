import Editor from "@monaco-editor/react";
import type { ColDef, GetRowIdParams } from "ag-grid-community";
import {
  Bug,
  ChevronDown,
  ChevronRight,
  Info,
  PanelLeftClose,
  PanelLeftOpen,
  Play,
  Search,
  Table2,
} from "lucide-react";
import { useCallback, useMemo, useRef, useState } from "react";
import {
  defaultDebugSql,
  useDbDialect,
  useDbQuery,
  useTableColumns,
  useTableList,
} from "@/api/hooks";
import { Spinner } from "@/components/kibo-ui/spinner";
import { DataGrid } from "@/components/shared/data-grid";
import { AlertCallout } from "@/components/ui/alert-callout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PageHeader } from "@/components/ui/page-header";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useLocalToggle } from "@/hooks/use-local-toggle";
import { useIsMobile } from "@/hooks/use-mobile";
import { useTheme } from "@/hooks/use-theme";
import {
  readStringParam,
  useUrlSearchInput,
  useUrlSearchState,
} from "@/hooks/use-url-search-state";
import { useCanRequest, useIsAdmin } from "@/lib/use-can";
import { cn } from "@/lib/utils";
import { filterTables } from "./filter-tables";
import { formatDebugCell } from "./format-cell";

// ── Table Browser Sidebar ──────────────────────────────────────────────────

function TableBrowser({
  expandedTable,
  onSelectTable,
  onToggleTable,
  className,
}: {
  expandedTable: string;
  onSelectTable: (tableName: string) => void;
  onToggleTable: (tableName: string) => void;
  className?: string;
}) {
  const dialectQuery = useDbDialect();
  const tablesQuery = useTableList(dialectQuery.data);
  const { data: tablesResult } = tablesQuery;
  const isLoading = dialectQuery.isLoading || tablesQuery.isLoading;
  const loadError = dialectQuery.error ?? tablesQuery.error;

  const tables = useMemo(() => {
    if (!tablesResult?.rows) return [];
    return tablesResult.rows.map((row) => String(row[0]));
  }, [tablesResult]);

  const [search, setSearch] = useUrlSearchInput("tables");
  const visibleTables = useMemo(() => filterTables(tables, search), [tables, search]);

  return (
    <div
      className={cn(
        "w-[220px] shrink-0 border-r border-border flex flex-col min-h-0 overflow-hidden",
        className,
      )}
    >
      <div className="px-3 py-2 border-b border-border shrink-0">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-muted-foreground" />
          <Input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search tables"
            aria-label="Search tables"
            className="h-8 pl-7 text-xs md:text-xs"
          />
        </div>
      </div>
      {/* Radix lays the viewport out as a table, which stops long names from truncating. */}
      <ScrollArea className="flex-1 min-h-0 [&_[data-slot=scroll-area-viewport]>div]:block!">
        <div className="py-1">
          {isLoading && (
            <div className="space-y-2 px-3 py-2">
              {Array.from({ length: 8 }, (_, i) => (
                <Skeleton key={i} className="h-4 w-full" />
              ))}
            </div>
          )}
          {!isLoading && loadError && (
            <div className="px-3 py-2 text-status-error-strong text-xs break-words">
              {loadError.message}
            </div>
          )}
          {!isLoading && tables.length > 0 && visibleTables.length === 0 && (
            <div className="px-3 py-2 text-muted-foreground text-xs">No matching tables</div>
          )}
          {visibleTables.map((name) => (
            <TableItem
              key={name}
              name={name}
              expanded={expandedTable === name}
              onToggle={() => onToggleTable(name)}
              onSelect={() => onSelectTable(name)}
            />
          ))}
        </div>
      </ScrollArea>
    </div>
  );
}

function TableItem({
  name,
  expanded,
  onToggle,
  onSelect,
}: {
  name: string;
  expanded: boolean;
  onToggle: () => void;
  onSelect: () => void;
}) {
  const { data: dialect } = useDbDialect();
  const { data: columnsResult } = useTableColumns(expanded ? name : null, dialect);

  const columns = useMemo(() => {
    if (!columnsResult?.rows) return [];
    // Both engines return: cid, name, type, notnull, dflt_value, pk
    return columnsResult.rows.map((row) => ({
      name: String(row[1]),
      type: String(row[2] || ""),
      pk: Boolean(row[5]),
    }));
  }, [columnsResult]);

  return (
    <div>
      <div className="flex items-center gap-1 px-2 py-1 hover:bg-muted/50 group">
        <button
          type="button"
          className="p-0.5 text-muted-foreground hover:text-foreground"
          aria-label={`Columns of ${name}`}
          aria-expanded={expanded}
          onClick={onToggle}
        >
          {expanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
        </button>
        <button
          type="button"
          className="flex min-w-0 items-center gap-1.5 text-sm text-foreground hover:text-primary"
          title={name}
          onClick={onSelect}
        >
          <Table2 className="h-3 w-3 text-muted-foreground shrink-0" />
          <span className="truncate font-mono text-xs">{name}</span>
        </button>
      </div>
      {expanded && columns.length > 0 && (
        <div className="ml-6 pb-1">
          {columns.map((col) => (
            <div
              key={col.name}
              className="flex items-center gap-1.5 px-2 py-0.5 text-xs text-muted-foreground"
            >
              <span className="font-mono truncate">{col.name}</span>
              <span className="shrink-0 font-mono text-meta">{col.type}</span>
              {col.pk ? <span className="shrink-0 text-meta">primary key</span> : null}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ── Main Debug Page ────────────────────────────────────────────────────────

export default function DebugPage() {
  // The server runs SQL only for a role with full access. A role can list this
  // page without it, so it gets a note in place of the explorer. Until a fresh
  // whoami answers, a role that may have full access sees nothing yet.
  const canQuery = useCanRequest();
  const mayHaveFullAccess = useIsAdmin();
  if (!canQuery) {
    if (mayHaveFullAccess) return null;
    return (
      <div className="flex flex-col gap-4">
        <PageHeader icon={Bug} title="Debug" />
        <AlertCallout tone="neutral" icon={Info} role="note">
          Running SQL needs a role with full access.
        </AlertCallout>
      </div>
    );
  }
  return <DatabaseExplorer />;
}

function DatabaseExplorer() {
  const { theme } = useTheme();
  const { searchParams, setParam, setParams } = useUrlSearchState();
  const dbQuery = useDbQuery();
  const { data: dialect } = useDbDialect();
  // Empty until the probe names the engine: each engine has its own catalog SQL.
  const defaultSql = dialect ? defaultDebugSql(dialect) : "";
  const sql = readStringParam(searchParams, "sql", defaultSql);
  const expandedTable = readStringParam(searchParams, "table");
  const [tablesCollapsed, setTablesCollapsed] = useLocalToggle("debug:tables-collapsed", false);
  // Below md the tables list is a closed drawer, not a 220px column
  const isMobile = useIsMobile();
  const [tablesSheetOpen, setTablesSheetOpen] = useState(false);
  const tablesHidden = isMobile ? !tablesSheetOpen : tablesCollapsed;
  const toggleTables = () =>
    isMobile ? setTablesSheetOpen(!tablesSheetOpen) : setTablesCollapsed(!tablesCollapsed);
  const editorRef = useRef<{ getValue: () => string } | null>(null);

  const executeQuery = useCallback(() => {
    const currentSql = editorRef.current?.getValue() ?? sql;
    if (currentSql.trim()) {
      dbQuery.mutate({ sql: currentSql.trim() });
    }
  }, [sql, dbQuery]);

  function handleSelectTable(tableName: string) {
    const newSql = `SELECT * FROM ${tableName} LIMIT 50`;
    setParams({ table: tableName, sql: newSql }, { defaultValues: { sql: defaultSql } });
    dbQuery.mutate({ sql: newSql });
    // Picking a table on a phone closes the drawer to show results
    setTablesSheetOpen(false);
  }

  function handleToggleTable(tableName: string) {
    setParam("table", expandedTable === tableName ? "" : tableName);
  }

  function handleEditorMount(editor: { getValue: () => string }) {
    editorRef.current = editor;
    // Add Cmd/Ctrl+Enter keybinding
    // Monaco editor instance has addCommand at runtime but the onMount type is minimal
    const monacoEditor = editor as unknown as {
      addCommand: (keybinding: number, handler: () => void) => void;
    };
    monacoEditor.addCommand(
      // Monaco KeyMod.CtrlCmd | KeyCode.Enter = 2048 | 3
      2048 | 3,
      () => executeQuery(),
    );
  }

  // Dynamic columns from query result
  const columnDefs = useMemo<ColDef[]>(() => {
    if (!dbQuery.data?.columns) return [];
    return dbQuery.data.columns.map((col) => ({
      field: col,
      headerName: col,
      flex: 1,
      minWidth: 120,
      valueFormatter: formatDebugCell,
    }));
  }, [dbQuery.data?.columns]);

  // Convert row arrays to objects for AG Grid
  const rowData = useMemo(() => {
    if (!dbQuery.data) return [];
    return dbQuery.data.rows.map((row) =>
      Object.fromEntries(dbQuery.data.columns.map((col, i) => [col, row[i]])),
    );
  }, [dbQuery.data]);

  const getRowId = useCallback(
    (params: GetRowIdParams) => String(params.data?.id ?? JSON.stringify(params.data)),
    [],
  );

  return (
    <div className="flex flex-col flex-1 min-h-0 gap-0">
      {/* Header */}
      <PageHeader icon={Bug} title="Debug" className="pb-3" />

      {/* Main content: sidebar + editor/results */}
      <div className="flex flex-1 min-h-0 border border-border rounded-md overflow-hidden">
        {/* Table browser sidebar */}
        {!isMobile && !tablesCollapsed && (
          <TableBrowser
            expandedTable={expandedTable}
            onSelectTable={handleSelectTable}
            onToggleTable={handleToggleTable}
          />
        )}
        {/* Phone: tables in a left drawer, editor/results full width */}
        {isMobile && (
          <Sheet open={tablesSheetOpen} onOpenChange={setTablesSheetOpen}>
            <SheetContent
              side="left"
              className="w-[85vw] gap-0 p-0 pt-10"
              // Keep the phone keyboard closed until the user taps the search box.
              onOpenAutoFocus={(e) => e.preventDefault()}
            >
              <SheetTitle className="sr-only">Tables</SheetTitle>
              <SheetDescription className="sr-only">
                Pick a table to query it, or expand it to see its columns.
              </SheetDescription>
              <TableBrowser
                className="w-full flex-1 border-r-0"
                expandedTable={expandedTable}
                onSelectTable={handleSelectTable}
                onToggleTable={handleToggleTable}
              />
            </SheetContent>
          </Sheet>
        )}

        {/* Right panel: editor + results */}
        <div className="flex flex-col flex-1 min-h-0 min-w-0">
          {/* Monaco editor */}
          {/* Shorter editor on a phone, results get the room */}
          <div className="border-b border-border shrink-0 h-[clamp(88px,16dvh,140px)] md:h-[clamp(96px,22vh,200px)]">
            <Editor
              language="sql"
              theme={theme === "dark" ? "vs-dark" : "vs"}
              value={sql}
              onChange={(value) => setParam("sql", value ?? "", { defaultValue: defaultSql })}
              onMount={handleEditorMount}
              options={{
                minimap: { enabled: false },
                scrollBeyondLastLine: false,
                fontSize: 13,
                // No gutter on a phone, the query gets the width
                lineNumbers: isMobile ? "off" : "on",
                wordWrap: "on",
                automaticLayout: true,
                padding: { top: 8 },
              }}
            />
          </div>

          {/* Toolbar */}
          {/* Toolbar wraps so the run button and the stats never clip */}
          <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2 border-b border-border bg-muted/30">
            {/* On a phone the drawer toggle is a labelled "Tables" button */}
            {isMobile ? (
              <Button
                variant="outline"
                size="sm"
                className="shrink-0 gap-1.5"
                aria-expanded={tablesSheetOpen}
                onClick={toggleTables}
              >
                <PanelLeftOpen className="h-3.5 w-3.5" />
                Tables
              </Button>
            ) : (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="shrink-0"
                    aria-label={tablesHidden ? "Show table list" : "Hide table list"}
                    aria-pressed={tablesHidden}
                    onClick={toggleTables}
                  >
                    {tablesHidden ? (
                      <PanelLeftOpen className="h-4 w-4" />
                    ) : (
                      <PanelLeftClose className="h-4 w-4" />
                    )}
                  </Button>
                </TooltipTrigger>
                <TooltipContent>
                  {tablesHidden ? "Show table list" : "Hide table list"}
                </TooltipContent>
              </Tooltip>
            )}

            <Button
              size="sm"
              className="gap-1.5"
              onClick={executeQuery}
              disabled={dbQuery.isPending}
            >
              {dbQuery.isPending ? (
                <Spinner className="size-3.5" />
              ) : (
                <Play className="h-3.5 w-3.5" />
              )}
              Run query
            </Button>

            <span className="hidden text-xs text-muted-foreground md:inline">
              {navigator.platform.includes("Mac") ? "⌘" : "Ctrl"}+Enter
            </span>

            {expandedTable && (
              <span
                className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
                title={expandedTable}
              >
                <Table2 className="h-3 w-3 shrink-0" />
                <span className="truncate font-mono">{expandedTable}</span>
              </span>
            )}

            {dbQuery.data && (
              <div className="ml-auto flex items-center gap-3 font-mono text-xs tabular-nums text-muted-foreground">
                <span>
                  {dbQuery.data.total} {dbQuery.data.total === 1 ? "row" : "rows"}
                </span>
                <span>{dbQuery.data.elapsed} ms</span>
              </div>
            )}

            {dbQuery.error && (
              <span className="ml-auto min-w-0 break-words text-sm text-status-error-strong">
                {dbQuery.error instanceof Error ? dbQuery.error.message : "Query failed"}
              </span>
            )}
          </div>

          {/* Results grid */}
          <div className="flex flex-1 min-h-0 flex-col">
            <DataGrid
              rowData={rowData}
              columnDefs={columnDefs}
              loading={dbQuery.isPending}
              emptyMessage="Run a query to see results"
              enableCellTextSelection
              getRowId={getRowId}
              pagination
              paginationPageSize={50}
              paginationQueryKey="debugResults"
              // The explorer's frame already draws the border.
              className="[&_.ag-root-wrapper]:rounded-none! [&_.ag-root-wrapper]:border-0!"
              pagerClassName="px-3 pb-2"
            />
          </div>
        </div>
      </div>
    </div>
  );
}
