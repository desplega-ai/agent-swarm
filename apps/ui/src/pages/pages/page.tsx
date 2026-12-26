import type { ColDef, RowClickedEvent } from "ag-grid-community";
import { Globe } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useAgents } from "@/api/hooks/use-agents";
import { useFavoriteToggle } from "@/api/hooks/use-favorites";
import { useFeatureGate } from "@/api/hooks/use-feature-gate";
import { useAllPages } from "@/api/hooks/use-pages";
import type { PageAuthMode, PageListItem } from "@/api/types";
import { UpgradeRequired } from "@/components/feature-gate/upgrade-required";
import { AgentLink } from "@/components/shared/agent-link";
import { DataGrid } from "@/components/shared/data-grid";
import { EmptyState } from "@/components/shared/empty-state";
import { FavoriteButton } from "@/components/shared/favorite-button";
import { FAVORITE_COLUMN } from "@/components/shared/favorite-column";
import { FilterField, FiltersPopover } from "@/components/shared/filters-popover";
import { ListFilterBar } from "@/components/shared/list-filter-bar";
import { MobileList, MobileListRow } from "@/components/shared/mobile-list";
import { SearchBox } from "@/components/shared/search-box";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import { SearchableSelect } from "@/components/ui/searchable-select";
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
import { useCanSeeHref } from "@/lib/command-palette/routes-context";
import { isRowNavigationSuppressed } from "@/lib/grid-row-click";
import { matchesSearchTerms, searchText } from "@/lib/list-search";
import { extensionHref, pageExtensionName } from "@/lib/managed-assets";
import { formatSmartTime } from "@/lib/utils";
import { PAGE_ACCESS_LABEL } from "./page-access";

/** The owner of a page in words: its agent, or the extension that installed it. */
function pageOwnerName(page: PageListItem, agentNameById: ReadonlyMap<string, string>): string {
  return pageExtensionName(page.agentId) ?? agentNameById.get(page.agentId) ?? page.agentId;
}

function PageOwner({ page }: { page: PageListItem }) {
  const canSeeHref = useCanSeeHref();
  const extensionName = pageExtensionName(page.agentId);
  if (!extensionName) return <AgentLink agentId={page.agentId} className="font-sans" />;
  const href = page.managedBy && extensionHref(page.managedBy.extensionId);
  if (!href || !canSeeHref(href)) {
    return <span className="truncate text-xs text-muted-foreground">{extensionName}</span>;
  }
  return (
    <Link to={href} className="truncate text-xs text-primary hover:underline">
      {extensionName}
    </Link>
  );
}

/** Short type label for a phone row ("text/html" is noise next to the title). */
function contentTypeLabel(contentType: string): string {
  if (contentType === "text/html") return "HTML";
  if (contentType === "application/json") return "JSON";
  if (contentType.includes("svg")) return "SVG";
  return contentType;
}

/** Phone list page size; "Show more" adds another step. */
const PHONE_PAGE_STEP = 30;

const AUTH_FILTERS = ["all", "public", "authed", "password"] as const;
const CONTENT_TYPE_FILTERS = ["all", "text/html", "application/json"] as const;

export default function PagesListingPage() {
  const navigate = useNavigate();
  const isMobile = useIsMobile();
  const [phoneLimit, setPhoneLimit] = useState(PHONE_PAGE_STEP);
  const { searchParams, setParam, setParams } = useUrlSearchState();
  const search = readStringParam(searchParams, "search");
  const authParam = readStringParam(searchParams, "auth", "all");
  const authFilter = AUTH_FILTERS.includes(authParam as (typeof AUTH_FILTERS)[number])
    ? (authParam as (typeof AUTH_FILTERS)[number])
    : "all";
  const contentTypeParam = readStringParam(searchParams, "contentType", "all");
  const contentTypeFilter = CONTENT_TYPE_FILTERS.includes(
    contentTypeParam as (typeof CONTENT_TYPE_FILTERS)[number],
  )
    ? (contentTypeParam as (typeof CONTENT_TYPE_FILTERS)[number])
    : "all";
  const agentFilter = readStringParam(searchParams, "agent", "all");
  const favoritesOnly = readBooleanParam(searchParams, "favorites");
  const gate = useFeatureGate("1.79.0");
  // Pass `enabled: false` indirectly by skipping the data fetch when gated —
  // but we still need all hooks declared unconditionally, so just gate the
  // EARLY-RETURN below; the data hook runs harmlessly on older servers (it
  // will 404, react-query swallows). Cheap, keeps hook order stable.
  const { data, isLoading } = useAllPages();
  const { data: agents } = useAgents();
  const favoriteToggle = useFavoriteToggle("page");
  const agentNameById = useMemo(
    () => new Map((agents ?? []).map((agent) => [agent.id, agent.name])),
    [agents],
  );
  const rows = useMemo<PageListItem[]>(() => {
    return [...(data?.pages ?? [])].sort((a, b) => {
      if (a.favorite !== b.favorite) return a.favorite ? -1 : 1;
      return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
    });
  }, [data]);
  const filteredRows = useMemo(
    () =>
      rows.filter((page) => {
        if (authFilter !== "all" && page.authMode !== authFilter) return false;
        if (contentTypeFilter !== "all" && page.contentType !== contentTypeFilter) return false;
        if (agentFilter !== "all" && page.agentId !== agentFilter) return false;
        if (favoritesOnly && !page.favorite) return false;
        return true;
      }),
    [agentFilter, authFilter, contentTypeFilter, favoritesOnly, rows],
  );

  // The grid searches through AG Grid's quick filter; the phone list has no
  // grid, so it applies the same terms here (title, description, slug, agent).
  const phoneRows = useMemo(() => {
    if (!search.trim()) return filteredRows;
    return filteredRows.filter((page) =>
      matchesSearchTerms(
        searchText([page.title, page.description, page.slug, pageOwnerName(page, agentNameById)]),
        search,
      ),
    );
  }, [agentNameById, filteredRows, search]);
  const activeFilterCount =
    (authFilter !== "all" ? 1 : 0) +
    (contentTypeFilter !== "all" ? 1 : 0) +
    (agentFilter !== "all" ? 1 : 0) +
    (favoritesOnly ? 1 : 0);

  const columnDefs = useMemo<ColDef<PageListItem>[]>(
    () => [
      {
        ...FAVORITE_COLUMN,
        getQuickFilterText: () => "",
        cellRenderer: (params: { data: PageListItem | undefined }) => {
          const page = params.data;
          if (!page) return null;
          return (
            <FavoriteButton
              favorite={page.favorite}
              disabled={favoriteToggle.isPending && favoriteToggle.variables?.itemId === page.id}
              onToggle={() => favoriteToggle.mutate({ itemId: page.id, favorite: !page.favorite })}
            />
          );
        },
      },
      {
        field: "title",
        headerName: "Title",
        flex: 2,
        minWidth: 220,
        // Keep page slugs searchable in the grid quick filter even without a Slug column.
        getQuickFilterText: (params) =>
          [params.data?.title, params.data?.slug].filter(Boolean).join(" "),
        cellRenderer: (params: { value: string; data: PageListItem | undefined }) => {
          const page = params.data;
          if (!page) return null;
          return (
            <Link
              to={`/pages/${page.id}`}
              className="text-primary hover:underline font-medium"
              onClick={(e) => e.stopPropagation()}
            >
              {params.value}
            </Link>
          );
        },
      },
      {
        field: "description",
        headerName: "Description",
        flex: 2,
        minWidth: 200,
        cellRenderer: (params: { value: string | undefined }) => (
          <span title={params.value} className="truncate text-muted-foreground">
            {params.value || "—"}
          </span>
        ),
      },
      {
        field: "agentId",
        headerName: "Agent",
        width: 160,
        valueGetter: (params) => (params.data ? pageOwnerName(params.data, agentNameById) : ""),
        cellRenderer: (params: { data: PageListItem | undefined }) => (
          <div
            className="flex h-full w-full items-center"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
          >
            {params.data ? <PageOwner page={params.data} /> : null}
          </div>
        ),
      },
      {
        field: "authMode",
        headerName: "Access",
        width: 120,
        getQuickFilterText: () => "",
        valueFormatter: (params: { value?: PageAuthMode | null }) =>
          params.value ? PAGE_ACCESS_LABEL[params.value] : "",
      },
      {
        field: "viewCount",
        headerName: "Views",
        width: 90,
        type: "numericColumn",
        cellClass: "ag-right-aligned-cell font-mono tabular-nums",
        getQuickFilterText: () => "",
        valueFormatter: (params) => String(params.value ?? 0),
      },
      {
        field: "updatedAt",
        headerName: "Updated",
        width: 150,
        getQuickFilterText: () => "",
        valueFormatter: (params) => (params.value ? formatSmartTime(params.value) : ""),
      },
    ],
    [agentNameById, favoriteToggle],
  );

  const onRowClicked = useCallback(
    (event: RowClickedEvent<PageListItem>) => {
      // The star sits in the row: without this guard a star click also opened the page.
      if (isRowNavigationSuppressed(event.event?.target)) return;
      if (event.data) void navigate(`/pages/${event.data.id}`);
    },
    [navigate],
  );

  const isEmpty = !isLoading && rows.length === 0;
  const hasActiveFilters =
    search !== "" ||
    authFilter !== "all" ||
    contentTypeFilter !== "all" ||
    agentFilter !== "all" ||
    favoritesOnly;

  const clearFilters = useCallback(() => {
    setParams(
      {
        search: "",
        auth: "all",
        contentType: "all",
        agent: "all",
        favorites: "",
      },
      {
        defaultValues: { auth: "all", contentType: "all", agent: "all" },
        reset: ["pagesPage"],
      },
    );
  }, [setParams]);

  if (!gate.supported) {
    return (
      <UpgradeRequired
        feature="Pages"
        requiredVersion={gate.requiredVersion}
        currentVersion={gate.currentVersion}
      />
    );
  }

  return (
    <div className="flex flex-col flex-1 min-h-0 gap-4">
      <PageHeader title="Pages" />

      {/* No filter chrome over a first-run empty state — nothing to filter. */}
      {isEmpty ? null : isMobile ? (
        // One row on a phone: search, then every facet behind Filters (n).
        <div className="flex shrink-0 items-center gap-2">
          <SearchBox
            value={search}
            onChange={(value) => {
              setPhoneLimit(PHONE_PAGE_STEP);
              setParam("search", value, { reset: ["pagesPage"] });
            }}
            placeholder="Search pages…"
            ariaLabel="Search pages"
            className="flex-1"
          />
          <FiltersPopover
            activeCount={activeFilterCount}
            footer={
              activeFilterCount > 0 || search !== "" ? (
                <Button variant="ghost" size="sm" className="w-full" onClick={clearFilters}>
                  Clear filters
                </Button>
              ) : undefined
            }
          >
            <FilterField label="Access">
              <Select
                value={authFilter}
                onValueChange={(value) =>
                  setParam("auth", value, {
                    defaultValue: "all",
                    reset: ["pagesPage"],
                  })
                }
              >
                <SelectTrigger className="w-full">
                  <SelectValue placeholder="Access" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Any access</SelectItem>
                  <SelectItem value="public">{PAGE_ACCESS_LABEL.public}</SelectItem>
                  <SelectItem value="authed">{PAGE_ACCESS_LABEL.authed}</SelectItem>
                  <SelectItem value="password">{PAGE_ACCESS_LABEL.password}</SelectItem>
                </SelectContent>
              </Select>
            </FilterField>
            <FilterField label="Format">
              <Select
                value={contentTypeFilter}
                onValueChange={(value) =>
                  setParam("contentType", value, {
                    defaultValue: "all",
                    reset: ["pagesPage"],
                  })
                }
              >
                <SelectTrigger className="w-full">
                  <SelectValue placeholder="Format" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All formats</SelectItem>
                  <SelectItem value="text/html">HTML</SelectItem>
                  <SelectItem value="application/json">JSON</SelectItem>
                </SelectContent>
              </Select>
            </FilterField>
            <FilterField label="Agent">
              <Select
                value={agentFilter}
                onValueChange={(value) =>
                  setParam("agent", value, {
                    defaultValue: "all",
                    reset: ["pagesPage"],
                  })
                }
              >
                <SelectTrigger className="w-full">
                  <SelectValue placeholder="Agent" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All agents</SelectItem>
                  {(agents ?? []).map((agent) => (
                    <SelectItem key={agent.id} value={agent.id}>
                      {agent.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FilterField>
            <label className="flex min-h-9 cursor-pointer select-none items-center justify-between gap-2 text-sm">
              Favorites only
              <Switch
                size="sm"
                checked={favoritesOnly}
                onCheckedChange={(checked) =>
                  setParam("favorites", checked ? "true" : "", {
                    reset: ["pagesPage"],
                  })
                }
              />
            </label>
          </FiltersPopover>
        </div>
      ) : (
        <ListFilterBar
          searchValue={search}
          onSearchChange={(value) => setParam("search", value, { reset: ["pagesPage"] })}
          searchPlaceholder="Search pages…"
          hasActiveFilters={hasActiveFilters}
          onClear={clearFilters}
        >
          <Select
            value={authFilter}
            onValueChange={(value) =>
              setParam("auth", value, {
                defaultValue: "all",
                reset: ["pagesPage"],
              })
            }
          >
            <SelectTrigger className="w-[140px]">
              <SelectValue placeholder="Access" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Any access</SelectItem>
              <SelectItem value="public">{PAGE_ACCESS_LABEL.public}</SelectItem>
              <SelectItem value="authed">{PAGE_ACCESS_LABEL.authed}</SelectItem>
              <SelectItem value="password">{PAGE_ACCESS_LABEL.password}</SelectItem>
            </SelectContent>
          </Select>
          <Select
            value={contentTypeFilter}
            onValueChange={(value) =>
              setParam("contentType", value, {
                defaultValue: "all",
                reset: ["pagesPage"],
              })
            }
          >
            <SelectTrigger className="w-[160px]">
              <SelectValue placeholder="Format" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All formats</SelectItem>
              <SelectItem value="text/html">HTML</SelectItem>
              <SelectItem value="application/json">JSON</SelectItem>
            </SelectContent>
          </Select>
          <SearchableSelect
            value={agentFilter}
            onChange={(value) =>
              setParam("agent", value, {
                defaultValue: "all",
                reset: ["pagesPage"],
              })
            }
            triggerClassName="w-[200px]"
            placeholder="Agent"
            searchPlaceholder="Search agents…"
            options={[
              { value: "all", label: "All agents" },
              ...(agents ?? []).map((agent) => ({ value: agent.id, label: agent.name })),
            ]}
          />
          <Select
            value={favoritesOnly ? "favorites" : "all"}
            onValueChange={(value) =>
              setParam("favorites", value === "favorites" ? "true" : "", {
                reset: ["pagesPage"],
              })
            }
          >
            <SelectTrigger className="w-[150px]">
              <SelectValue placeholder="Favorites" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All pages</SelectItem>
              <SelectItem value="favorites">Favorites only</SelectItem>
            </SelectContent>
          </Select>
        </ListFilterBar>
      )}

      {isEmpty ? (
        <EmptyState
          icon={Globe}
          title="No pages yet"
          description="Ask an agent for a report or a dashboard, and it shows up here."
          entity="page"
          fullPage
        />
      ) : isMobile ? (
        <MobileList
          label="Pages"
          loading={isLoading}
          emptyMessage="No pages match the current filters"
          // Hug a short list; a long one still scrolls inside the card.
          className="flex-initial"
          footer={
            phoneRows.length > phoneLimit ? (
              <Button
                variant="ghost"
                className="w-full"
                onClick={() => setPhoneLimit((n) => n + PHONE_PAGE_STEP)}
              >
                Show more ({phoneRows.length - phoneLimit} left)
              </Button>
            ) : undefined
          }
        >
          {phoneRows.slice(0, phoneLimit).map((page) => (
            <MobileListRow
              key={page.id}
              to={`/pages/${page.id}`}
              title={page.title}
              meta={[
                page.description,
                page.authMode === "authed" ? null : PAGE_ACCESS_LABEL[page.authMode],
                contentTypeLabel(page.contentType),
                agentNameById.has(page.agentId) || pageExtensionName(page.agentId)
                  ? pageOwnerName(page, agentNameById)
                  : null,
                formatSmartTime(page.updatedAt),
              ]}
              controls={[
                <FavoriteButton
                  key="favorite"
                  favorite={page.favorite}
                  disabled={
                    favoriteToggle.isPending && favoriteToggle.variables?.itemId === page.id
                  }
                  onToggle={() =>
                    favoriteToggle.mutate({ itemId: page.id, favorite: !page.favorite })
                  }
                  className="size-11 [&_svg]:size-5"
                />,
              ]}
            />
          ))}
        </MobileList>
      ) : (
        <DataGrid
          rowData={filteredRows}
          columnDefs={columnDefs}
          quickFilterText={search}
          onRowClicked={onRowClicked}
          loading={isLoading}
          emptyMessage="No pages match the current filters"
          paginationQueryKey="pages"
        />
      )}
    </div>
  );
}
