import { LayoutGrid, List, PackageSearch } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { useUiTelemetryOnce } from "@/api/hooks/use-ui-telemetry";
import { FeatureFlagRoute } from "@/components/layout/feature-flag-route";
import { EmptyState } from "@/components/shared/empty-state";
import { PageSkeleton } from "@/components/shared/page-skeleton";
import { SearchBox } from "@/components/shared/search-box";
import { Button } from "@/components/ui/button";
import { SegmentedControl } from "@/components/ui/segmented-control";
import {
  readStringParam,
  useUrlSearchInput,
  useUrlSearchState,
} from "@/hooks/use-url-search-state";
import { FeaturedBanner, GridView, ListView } from "./browse-views";
import { COMING_SOON, type ComingSoonApp, comingSoonSignup } from "./coming-soon";
import { GIVEAWAY_END } from "./giveaway";
import { type MarketplacePackage, useMarketplace } from "./marketplace-data";
import { useScrollMemory } from "./marketplace-nav";
import { InstallDialog } from "./package-parts";
import { LoadFailed } from "./page-block";
import { SignupDialog, useSignupsDone } from "./signup";

type Filter = "all" | "installed";
type View = "list" | "grid";

const FILTERS: readonly Filter[] = ["all", "installed"];

const VIEW_KEY = "marketplace-view";

/** The extensions of the banner, by name. It leaves out the installed ones. */
const FEATURED = [
  "ai-visibility",
  "competitor-radar",
  "lead-tracker",
  "email-health",
  "pr-reviewer",
];

function matches(pkg: MarketplacePackage, query: string): boolean {
  if (!query) return true;
  const text = [pkg.title, pkg.name, pkg.description, pkg.category, ...pkg.kinds, ...pkg.keywords]
    .join(" ")
    .toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .every((word) => text.includes(word));
}

/** Why the list has no registry extensions. The built-in ones show in each case. */
const REGISTRY_NOTES = {
  loading: "Loading the extensions of the registry.",
  unavailable: "The extension registry did not answer. The other extensions still work.",
  disabled: "The extension registry is off on this server.",
};

/** The route: the page shows only while the `AS_FF_MARKETPLACE` feature flag is on. */
export default function MarketplacePage() {
  return (
    <FeatureFlagRoute flag="MARKETPLACE">
      <MarketplaceBrowse />
    </FeatureFlagRoute>
  );
}

function MarketplaceBrowse() {
  const {
    packages,
    isLoading,
    ready,
    registry,
    registryRefreshing,
    refreshRegistry,
    error,
    retry,
  } = useMarketplace();
  // The query, the source filter and the view live in the URL (`?q=&tab=&view=`): a link
  // shows the same page, and Back from an extension returns to it.
  const { searchParams, setParam, setParams } = useUrlSearchState();
  const [query, setQuery] = useUrlSearchInput("q");
  const tab = readStringParam(searchParams, "tab", "all");
  const filter: Filter = FILTERS.includes(tab as Filter) ? (tab as Filter) : "all";
  // With no `view` in the URL, the last choice on this browser applies.
  const viewParam = readStringParam(searchParams, "view") || localStorage.getItem(VIEW_KEY);
  const view: View = viewParam === "grid" ? "grid" : "list";
  const pageRef = useRef<HTMLDivElement>(null);
  const [installing, setInstalling] = useState<MarketplacePackage | null>(null);

  const installed = useMemo(() => packages.filter((pkg) => pkg.installed), [packages]);
  const shown = useMemo(
    () =>
      (filter === "installed" ? installed : packages).filter((pkg) => matches(pkg, query.trim())),
    [packages, installed, filter, query],
  );
  // An app leaves this list when the registry or this swarm has its name. Without an answer of the
  // registry nobody knows that, so none shows.
  const coming = useMemo(() => {
    if (registry !== "ok") return [];
    const here = new Set(packages.map((pkg) => pkg.name));
    return COMING_SOON.filter((app) => !here.has(app.name));
  }, [registry, packages]);
  const comingSoon = useMemo(() => {
    const text = query.trim().toLowerCase();
    return filter === "installed"
      ? []
      : coming.filter((app) =>
          `${app.title} ${app.description} ${app.category}`.toLowerCase().includes(text),
        );
  }, [coming, filter, query]);
  const asked = useSignupsDone();
  const [asking, setAsking] = useState<ComingSoonApp | null>(null);
  // The banner shows on the plain page only: a search or a filter hides it.
  const plain = filter === "all" && !query.trim();
  const featured = useMemo(
    () => FEATURED.flatMap((name) => packages.filter((pkg) => pkg.name === name && !pkg.installed)),
    [packages],
  );
  const noneInstalled = filter === "installed" && installed.length === 0 && !query.trim();
  const giveaway = Date.now() < GIVEAWAY_END;

  const browse = {
    packages: shown,
    onInstall: setInstalling,
    comingSoon,
    asked,
    onAsk: setAsking,
  };

  useScrollMemory(pageRef, !isLoading);
  useUiTelemetryOnce(ready ? "marketplace" : undefined, {
    event: "feature.used",
    properties: { feature: "marketplace" },
  });

  if (isLoading) return <PageSkeleton />;
  if (!ready) return <LoadFailed error={error} onRetry={retry} />;

  return (
    // From `lg` up the shell does not scroll, so this page does. Below `lg` the shell scrolls.
    <div
      ref={pageRef}
      className="flex min-h-0 flex-1 flex-col lg:overflow-y-auto lg:pr-2 [&>*]:shrink-0"
    >
      {/* Sticky: the search, the source filter and the view stay while the extensions scroll. */}
      <div className="sticky top-0 z-20 -mx-1 flex flex-col gap-3 bg-background/95 px-1 py-3 backdrop-blur md:flex-row md:items-center">
        <div className="flex min-w-0 items-center gap-3 md:flex-1">
          <SearchBox
            value={query}
            onChange={setQuery}
            placeholder="Search extensions"
            ariaLabel="Search extensions"
            clearable
            className="min-w-0 flex-1"
          />
        </div>
        <div className="flex items-center justify-between gap-3 md:shrink-0">
          <div className="-mx-1 min-w-0 overflow-x-auto px-1">
            <SegmentedControl
              aria-label="Extensions to show"
              value={filter}
              onValueChange={(next) => setParam("tab", next, { defaultValue: "all" })}
              options={[
                { value: "all", label: `All ${packages.length + coming.length}` },
                { value: "installed", label: `Installed ${installed.length}` },
              ]}
            />
          </div>
          <SegmentedControl
            aria-label="View"
            className="shrink-0"
            value={view}
            onValueChange={(next) => {
              localStorage.setItem(VIEW_KEY, next);
              setParam("view", next);
            }}
            options={[
              {
                value: "list",
                label: <List aria-label="List" className="size-4" />,
                tooltip: "List",
              },
              {
                value: "grid",
                label: <LayoutGrid aria-label="Grid" className="size-4" />,
                tooltip: "Grid",
              },
            ]}
          />
        </div>
      </div>

      <div className="flex flex-col gap-8 pt-3 pb-6">
        {plain && (giveaway || featured.length > 0) ? (
          <FeaturedBanner packages={featured} giveaway={giveaway} onInstall={setInstalling} />
        ) : null}

        {registry !== "ok" && filter !== "installed" ? (
          <p className="-mb-4 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            {REGISTRY_NOTES[registry]}
            {registry === "unavailable" ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={registryRefreshing}
                onClick={refreshRegistry}
              >
                {registryRefreshing ? "Trying" : "Try again"}
              </Button>
            ) : null}
          </p>
        ) : null}

        {shown.length + comingSoon.length === 0 ? (
          <EmptyState
            icon={PackageSearch}
            title={noneInstalled ? "Nothing is installed yet" : "No extension matches"}
            description={
              noneInstalled
                ? "The extensions that you install show here."
                : "Try another word, or show all extensions."
            }
            action={
              <Button
                type="button"
                size="sm"
                variant="outline"
                // The search box may still hold a write of its text: an empty text replaces
                // it. Then one write of the URL clears the query and the filter.
                onClick={() => {
                  setQuery("");
                  setParams({ q: "", tab: "all" }, { defaultValues: { tab: "all" } });
                }}
              >
                Show all extensions
              </Button>
            }
          />
        ) : view === "list" ? (
          <ListView {...browse} />
        ) : (
          <GridView {...browse} />
        )}
      </div>

      <SignupDialog
        signup={asking ? comingSoonSignup(asking) : null}
        onClose={() => setAsking(null)}
      />
      {installing ? (
        <InstallDialog
          pkg={installing}
          open
          onOpenChange={(open) => {
            if (!open) setInstalling(null);
          }}
        />
      ) : null}
    </div>
  );
}
