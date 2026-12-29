import type { ColDef, RowClickedEvent } from "ag-grid-community";
import { Search } from "lucide-react";
import { useCallback, useMemo } from "react";
import { useNavigate } from "react-router-dom";
import { usePromptTemplates } from "@/api/hooks/use-prompt-templates";
import type { PromptTemplate } from "@/api/types";
import { DataGrid } from "@/components/shared/data-grid";
import { FilterField, FiltersPopover } from "@/components/shared/filters-popover";
import { MobileList, MobileListRow } from "@/components/shared/mobile-list";
import { SearchBox } from "@/components/shared/search-box";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PageHeader } from "@/components/ui/page-header";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useIsMobile } from "@/hooks/use-mobile";
import { readBooleanParam, readStringParam, useUrlSearchState } from "@/hooks/use-url-search-state";
import { matchesSearchTerms, searchText } from "@/lib/list-search";
import { formatSmartTime } from "@/lib/utils";
import {
  CustomizedBadge,
  TEMPLATE_STATE_LABEL,
  TemplateStateBadge,
} from "./components/template-facts";

const SCOPE_LABEL: Record<string, string> = { global: "Global", agent: "Agent", repo: "Repo" };

/** "Global", or "Agent: <id>" for a template that applies to one agent or repo. */
function scopeText(template: PromptTemplate): string {
  const scope = SCOPE_LABEL[template.scope] ?? template.scope;
  return template.scopeId ? `${scope}: ${template.scopeId}` : scope;
}

export default function TemplatesPage() {
  const navigate = useNavigate();
  const isMobile = useIsMobile();
  const { searchParams, setParam } = useUrlSearchState();
  const { data: templates, isLoading, isError, refetch } = usePromptTemplates();
  const search = readStringParam(searchParams, "search");
  const scopeFilter = readStringParam(searchParams, "scope", "all");
  const showDefaultsOnly = readBooleanParam(searchParams, "defaults");

  const filteredTemplates = useMemo(() => {
    if (!templates) return [];
    let filtered = [...templates];
    if (scopeFilter !== "all") {
      filtered = filtered.filter((t) => t.scope === scopeFilter);
    }
    if (showDefaultsOnly) {
      filtered = filtered.filter((t) => t.isDefault);
    }
    return filtered;
  }, [templates, scopeFilter, showDefaultsOnly]);

  // One search for both widths, so a phone finds the same templates as the grid.
  const searchedTemplates = useMemo(() => {
    if (!search.trim()) return filteredTemplates;
    return filteredTemplates.filter((t) =>
      matchesSearchTerms(
        searchText([
          t.eventType,
          t.scope,
          t.scopeId,
          TEMPLATE_STATE_LABEL[t.state],
          t.version,
          t.defaultDrifted ? "customized" : t.isDefault ? "default" : null,
        ]),
        search,
      ),
    );
  }, [filteredTemplates, search]);
  const activeFilterCount = (scopeFilter !== "all" ? 1 : 0) + (showDefaultsOnly ? 1 : 0);

  const columnDefs = useMemo<ColDef<PromptTemplate>[]>(
    () => [
      {
        field: "eventType",
        headerName: "Event type",
        flex: 2,
        minWidth: 260,
        cellRenderer: (params: { value: string }) => (
          <span title={params.value} className="truncate font-mono text-xs">
            {params.value}
          </span>
        ),
      },
      {
        field: "scope",
        headerName: "Scope",
        flex: 1,
        minWidth: 110,
        valueGetter: (params) => (params.data ? scopeText(params.data) : ""),
        tooltipValueGetter: (params) => (params.data?.scopeId ? params.value : undefined),
      },
      {
        field: "state",
        headerName: "State",
        width: 160,
        cellRenderer: (params: { value: PromptTemplate["state"] | undefined }) =>
          !params.value ? null : params.value === "enabled" ? (
            <span className="text-muted-foreground">{TEMPLATE_STATE_LABEL.enabled}</span>
          ) : (
            <TemplateStateBadge state={params.value} />
          ),
      },
      {
        field: "version",
        headerName: "Version",
        width: 96,
        type: "numericColumn",
        cellClass: "ag-right-aligned-cell font-mono tabular-nums",
      },
      {
        field: "isDefault",
        headerName: "Text",
        width: 130,
        cellRenderer: (params: { data: PromptTemplate | undefined }) =>
          params.data?.defaultDrifted ? (
            <CustomizedBadge />
          ) : params.data?.isDefault ? (
            <span className="text-muted-foreground">Default</span>
          ) : null,
      },
      {
        field: "updatedAt",
        headerName: "Updated",
        width: 150,
        valueFormatter: (params) => (params.value ? formatSmartTime(params.value) : ""),
      },
    ],
    [],
  );

  const onRowClicked = useCallback(
    (event: RowClickedEvent<PromptTemplate>) => {
      if (event.data?.id) void navigate(`/templates/${event.data.id}`);
    },
    [navigate],
  );

  if (isError) {
    return (
      <div className="flex flex-col flex-1 items-center justify-center gap-2 text-muted-foreground">
        <p>Could not load templates</p>
        <Button variant="outline" size="sm" onClick={() => void refetch()}>
          Retry
        </Button>
      </div>
    );
  }

  return (
    <div className="flex flex-col flex-1 min-h-0 gap-4">
      <PageHeader title="Templates" />

      {isMobile ? (
        // One row on a phone: search, then the facets behind Filters (n).
        <div className="flex items-center gap-2">
          <SearchBox
            value={search}
            onChange={(value) => setParam("search", value, { reset: ["templatesPage"] })}
            placeholder="Search templates…"
            ariaLabel="Search templates"
            className="flex-1"
          />
          <FiltersPopover activeCount={activeFilterCount}>
            <FilterField label="Scope">
              <Select
                value={scopeFilter}
                onValueChange={(value) =>
                  setParam("scope", value, { defaultValue: "all", reset: ["templatesPage"] })
                }
              >
                <SelectTrigger className="w-full">
                  <SelectValue placeholder="All scopes" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All scopes</SelectItem>
                  <SelectItem value="global">Global</SelectItem>
                  <SelectItem value="agent">Agent</SelectItem>
                  <SelectItem value="repo">Repo</SelectItem>
                </SelectContent>
              </Select>
            </FilterField>
            <label className="flex cursor-pointer select-none items-center justify-between gap-2 text-sm">
              Defaults only
              <Switch
                size="sm"
                checked={showDefaultsOnly}
                onCheckedChange={(checked) =>
                  setParam("defaults", checked ? "true" : "", { reset: ["templatesPage"] })
                }
              />
            </label>
          </FiltersPopover>
        </div>
      ) : (
        <div className="flex items-center gap-3">
          <div className="relative flex-1 max-w-sm">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              placeholder="Search templates…"
              value={search}
              onChange={(e) => setParam("search", e.target.value, { reset: ["templatesPage"] })}
              className="pl-9"
            />
          </div>
          <Select
            value={scopeFilter}
            onValueChange={(value) =>
              setParam("scope", value, { defaultValue: "all", reset: ["templatesPage"] })
            }
          >
            <SelectTrigger className="w-[140px]">
              <SelectValue placeholder="All scopes" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All scopes</SelectItem>
              <SelectItem value="global">Global</SelectItem>
              <SelectItem value="agent">Agent</SelectItem>
              <SelectItem value="repo">Repo</SelectItem>
            </SelectContent>
          </Select>
          <Button
            variant={showDefaultsOnly ? "secondary" : "outline"}
            size="sm"
            aria-pressed={showDefaultsOnly}
            onClick={() =>
              setParam("defaults", showDefaultsOnly ? "" : "true", { reset: ["templatesPage"] })
            }
          >
            Defaults only
          </Button>
        </div>
      )}

      {isMobile ? (
        <MobileList label="Templates" loading={isLoading} emptyMessage="No templates found">
          {searchedTemplates.map((t) => (
            <MobileListRow
              key={t.id}
              to={`/templates/${t.id}`}
              title={t.eventType}
              status={
                t.state !== "enabled" ? (
                  <TemplateStateBadge state={t.state} />
                ) : t.defaultDrifted ? (
                  <CustomizedBadge />
                ) : null
              }
              meta={[
                scopeText(t),
                `Version ${t.version}`,
                t.isDefault && !t.defaultDrifted ? "Default" : null,
                t.updatedAt ? formatSmartTime(t.updatedAt) : null,
              ]}
            />
          ))}
        </MobileList>
      ) : (
        <DataGrid
          rowData={searchedTemplates}
          columnDefs={columnDefs}
          onRowClicked={onRowClicked}
          loading={isLoading}
          emptyMessage="No templates found"
          paginationQueryKey="templates"
        />
      )}
    </div>
  );
}
