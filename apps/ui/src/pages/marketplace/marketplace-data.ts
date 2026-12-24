import { Bell, type LucideIcon, Package, ShieldCheck } from "lucide-react";
import { useMemo } from "react";
import {
  useExtensionCatalog,
  useExtensionRegistry,
  useExtensions,
  useRegistryExtension,
} from "@/api/hooks/use-extensions";
import type {
  Extension,
  ExtensionCatalogItem,
  ExtensionInstallSource,
  ExtensionManifest,
  ExtensionRegistryDetail,
  ExtensionRegistryItem,
  ExtensionRegistryListing,
} from "@/api/types";
import { compareSemver } from "@/lib/semver";
import { useCan } from "@/lib/use-can";
import { type ExampleGraphData, exampleGraphData, listedExample } from "./example-data";
import {
  PACKAGE_LISTINGS,
  type PackageListing,
  type PackageNeed,
  type PackageSetting,
} from "./package-listings";
import { titleOf } from "./package-title";

/** Built-in extensions that the registry replaces, by the name of the registry one. */
const REPLACED_BY: Record<string, string> = {
  "notify-on-complete": "slack-done-notifier",
  "require-ticket-ref": "ticket-ref-guard",
};

/**
 * `built-in` ships with this server. `registry` comes from the remote extension registry.
 * `custom` is on this swarm only, from an inline install.
 */
export type PackageOrigin = "built-in" | "registry" | "custom";

export interface InstalledPackage {
  id: string;
  enabled: boolean;
  /** It runs through its `ext:<name>` agent, with Lead rights: an install from before grants. */
  legacy: boolean;
  /** A stored version above the active one: a staged version, or what a rollback left. */
  pendingVersion: boolean;
  /**
   * The server recorded that this installation came from its catalog. False for an install from
   * before it recorded sources: the name says what it is, and nothing proves its content.
   */
  confirmed: boolean;
}

/** A newer catalog version than the installed one. */
export interface PackageUpdate {
  /** The installed version. */
  from: string;
}

export interface MarketplacePackage {
  name: string;
  title: string;
  description: string;
  /** Semver of the catalog entry, or of the installed version of a custom extension. */
  version: string;
  category: string;
  icon: LucideIcon;
  origin: PackageOrigin;
  /** Who made it. Null when nothing names a publisher. */
  publisher: { name: string; verified: boolean } | null;
  /** What an install or an update sends: the exact content that this entry describes. */
  source: ExtensionInstallSource;
  /** More words that the search finds. */
  keywords: string[];
  /** "Hooks", "1 script": what it ships. */
  kinds: string[];
  /** What an install grants. Null when this dashboard does not know it for this version. */
  operations: string[] | null;
  /**
   * The registry lists no operation for it. That is not the same as none: the registry misses
   * some that the code uses. Only the server knows them, after the install.
   */
  permissionsAfterInstall: boolean;
  needs: PackageNeed[];
  settings: PackageSetting[];
  moreSettings: number;
  highlights: string[];
  /** What the operator must know before the extension is on. */
  enableWarning: string | null;
  readme: string | null;
  /** The extension at work, as a small graph. Null when nobody wrote one. */
  example: ExampleGraphData | null;
  /** What the registry says about the code of its extension, and its images. The list has no manifest. */
  listed:
    | (Pick<ExtensionRegistryListing, "hooks" | "events" | "icon" | "cover"> & {
        manifest?: ExtensionManifest;
      })
    | null;
  installed: InstalledPackage | null;
  update: PackageUpdate | null;
}

const KIND_LABELS: Record<string, string> = {
  scripts: "script",
  schedules: "schedule",
  workflows: "workflow",
  skills: "skill",
  agentProfiles: "agent profile",
  pages: "page",
  apps: "app",
};

const HOOKS_KIND = "Hooks";

function kindLabels(counts: Record<string, number>, hooks: boolean): string[] {
  const kinds = Object.entries(counts)
    .filter(([, count]) => count > 0)
    .map(([kind, count]) => `${count} ${KIND_LABELS[kind] ?? kind}${count === 1 ? "" : "s"}`);
  return hooks ? [HOOKS_KIND, ...kinds] : kinds;
}

export function hasHooks(pkg: MarketplacePackage): boolean {
  return pkg.kinds.includes(HOOKS_KIND);
}

function manifestOf(row: Extension): ExtensionManifest | null {
  try {
    return JSON.parse(row.manifestJson) as ExtensionManifest;
  } catch {
    return null;
  }
}

function installedOf(row: Extension): InstalledPackage {
  return {
    id: row.id,
    enabled: row.enabled,
    legacy: row.identityMode === "legacy",
    pendingVersion: row.version > row.activeVersion,
    confirmed: row.source === "catalog" || row.source === "builtin",
  };
}

/**
 * A newer catalog version. A stored version above the active one is not an update: a rollback
 * leaves the same numbers, and an install of the same catalog content changes nothing then.
 */
function updateOf(row: Extension, catalogVersion: string): PackageUpdate | null {
  const from = manifestOf(row)?.version;
  return from && compareSemver(from, catalogVersion) < 0 ? { from } : null;
}

/**
 * Content that is not the catalog entry of its name. An inline or a registry install is never
 * it. An install with no recorded source (from before the server recorded them, which is every
 * older install of a catalog extension) keeps the catalog entry only while its version is not
 * above the catalog version. The page then claims nothing about its content: it shows the
 * permissions that the server gives, and the hook examples only next to the code of this release.
 */
function isForeign(row: Extension, catalogVersion: string): boolean {
  if (row.source === "inline" || row.source === "registry") return true;
  if (row.source === "catalog" || row.source === "builtin") return false;
  const version = manifestOf(row)?.version;
  return !version || compareSemver(version, catalogVersion) > 0;
}

function describe(name: string, listing: PackageListing | undefined) {
  return {
    source: { template: name },
    keywords: [],
    permissionsAfterInstall: false,
    listed: null,
    example: null,
    title: listing?.title ?? titleOf(name),
    category: listing?.category ?? "Other",
    icon: listing?.icon ?? Package,
    needs: listing?.needs ?? [],
    settings: listing?.settings ?? [],
    moreSettings: listing?.moreSettings ?? 0,
    highlights: listing?.highlights ?? [],
    enableWarning: listing?.enableWarning ?? null,
  };
}

export function catalogPackage(
  item: ExtensionCatalogItem,
  row: Extension | undefined,
): MarketplacePackage {
  const listing = PACKAGE_LISTINGS[item.name];
  return {
    ...describe(item.name, listing),
    name: item.name,
    description: item.description,
    version: item.version,
    origin: "built-in",
    example: exampleGraphData(item.name) ?? null,
    publisher: { name: "Agent Swarm", verified: true },
    // The catalog counts the items and not the hooks: an extension with no items has hooks only.
    kinds: kindLabels(item.assets, listing !== undefined || Object.keys(item.assets).length === 0),
    // The server can hold another version of the extension than this dashboard knows.
    operations: listing?.version === item.version ? listing.operations : null,
    readme: item.readme,
    // The catalog also says that it is installed: this holds when the row is not in the list.
    installed: row
      ? installedOf(row)
      : item.installed
        ? {
            id: item.installed.id,
            enabled: item.installed.enabled,
            legacy: false,
            pendingVersion: false,
            confirmed: false,
          }
        : null,
    update: row ? updateOf(row, item.version) : null,
  };
}

/** The glyphs of the registry categories, for a listing with no icon image. */
const REGISTRY_ICONS: Record<string, LucideIcon> = {
  Notifications: Bell,
  Governance: ShieldCheck,
};

/** "agent-profile" and 2 to "2 agent profiles". */
function assetLabels(assets: ExtensionRegistryListing["assets"]): string[] {
  const counts = new Map<string, number>();
  for (const { kind } of assets) {
    if (kind !== "hooks") counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  return [...counts].map(
    ([kind, count]) => `${count} ${kind.replaceAll("-", " ")}${count === 1 ? "" : "s"}`,
  );
}

/** An extension of the remote registry, with its installation when it has one. */
export function registryPackage(
  item: ExtensionRegistryItem | ExtensionRegistryDetail,
  row: Extension | undefined,
): MarketplacePackage {
  const { listing } = item;
  const settings = listing.settings ?? [];
  const shown = settings.filter((setting) => setting.required || !setting.advanced);
  const category = titleOf(listing.category ?? "Other");
  return {
    name: item.name,
    title: listing.title,
    description: item.description,
    version: item.version,
    category,
    icon: REGISTRY_ICONS[category] ?? Package,
    origin: "registry",
    publisher: { name: listing.publisher, verified: listing.verified },
    source: {
      registry: { name: item.name, version: item.version, contentHash: listing.contentHash },
    },
    keywords: [listing.publisher, ...(listing.tags ?? [])],
    kinds: [
      // The registry cannot read the events of every hook file.
      ...(listing.events.length > 0 || listing.assets.some(({ kind }) => kind === "hooks")
        ? [HOOKS_KIND]
        : []),
      ...assetLabels(listing.assets),
    ],
    operations: listing.operations.length > 0 ? listing.operations : null,
    permissionsAfterInstall: listing.operations.length === 0,
    needs: listing.needs,
    settings: shown.map(({ default: value, ...setting }) => ({
      ...setting,
      defaultValue: value === undefined ? undefined : String(value),
    })),
    moreSettings: settings.length - shown.length,
    highlights: listing.highlights ?? [],
    enableWarning: listing.enableWarning ?? null,
    readme: "readme" in item ? item.readme : null,
    example: listedExample(listing.example),
    listed: { ...listing, manifest: "manifest" in item ? item.manifest : undefined },
    installed: row ? installedOf(row) : null,
    update: row ? updateOf(row, item.version) : null,
  };
}

/** An installed extension that neither the catalog nor the registry lists now. */
export function customPackage(row: Extension): MarketplacePackage {
  const manifest = manifestOf(row);
  const { hooks, ...items } = manifest?.assets ?? {};
  const counts = Object.fromEntries(
    Object.entries(items).map(([kind, list]) => [kind, Array.isArray(list) ? list.length : 0]),
  );
  return {
    ...describe(row.name, undefined),
    name: row.name,
    description: row.description,
    version: manifest?.version ?? `v${row.activeVersion}`,
    origin: row.source === "registry" ? "registry" : "custom",
    publisher: null,
    kinds: kindLabels(counts, hooks !== undefined),
    operations: null,
    readme: null,
    installed: installedOf(row),
    update: null,
  };
}

export function useMarketplace() {
  const catalog = useExtensionCatalog();
  const extensions = useExtensions();
  // It never holds the page back: a registry that is down can take 10 s to answer.
  const registry = useExtensionRegistry();

  const { packages, replaced } = useMemo(() => {
    const rows = new Map((extensions.data ?? []).map((row) => [row.name, row]));
    const builtIn: MarketplacePackage[] = [];
    for (const item of catalog.data ?? []) {
      const row = rows.get(item.name);
      // Other content under a catalog name is not ours: it shows as a custom extension.
      if (row && isForeign(row, item.version)) continue;
      rows.delete(item.name);
      builtIn.push(catalogPackage(item, row));
    }
    const remote: MarketplacePackage[] = [];
    for (const item of registry.data?.extensions ?? []) {
      const row = rows.get(item.name);
      // The name is taken by content from another source: the server refuses the install.
      if (row && row.source !== "registry") continue;
      rows.delete(item.name);
      remote.push(registryPackage(item, row));
    }
    const listed = new Set(remote.map((pkg) => pkg.name));
    const isReplaced = (pkg: MarketplacePackage) =>
      !pkg.installed && listed.has(REPLACED_BY[pkg.name] ?? "");
    return {
      packages: [
        ...remote,
        ...builtIn.filter((pkg) => !isReplaced(pkg)),
        ...[...rows.values()].map(customPackage),
      ],
      replaced: builtIn.filter(isReplaced),
    };
  }, [catalog.data, extensions.data, registry.data]);

  return {
    /** The registry extensions first, then the built-in ones, then what is on this swarm only. */
    packages,
    /** Built-in ones that the list leaves out: a link to their page still works. */
    replaced,
    isLoading: catalog.isLoading || extensions.isLoading,
    /**
     * Both lists are here. Until then the pages offer no action: an install over an
     * installation that the page does not see replaces its settings.
     */
    ready:
      catalog.data !== undefined &&
      extensions.data !== undefined &&
      // A failed refresh leaves old lists: an install or a removal after them does not show.
      !catalog.isError &&
      !extensions.isError,
    /** Whether the registry extensions are in the list, and why not. */
    registry: registry.isPending
      ? ("loading" as const)
      : (registry.data?.status ?? ("unavailable" as const)),
    registryRefreshing: registry.isFetching,
    refreshRegistry: () => void registry.refetch(),
    error: catalog.error ?? extensions.error,
    retry: () => {
      void catalog.refetch();
      void extensions.refetch();
    },
  };
}

/**
 * One extension by name, for its page. The registry has more about its own extensions than the
 * list says, and a link to one of them works before the list is here.
 */
export function useMarketplacePackage(name: string | undefined) {
  const marketplace = useMarketplace();
  const { data: rows } = useExtensions();
  const listed = [...marketplace.packages, ...marketplace.replaced].find(
    (entry) => entry.name === name,
  );
  const remote = useRegistryExtension(name, {
    enabled: marketplace.ready && (!listed || listed.origin === "registry"),
  });
  const detail = !listed || listed.origin === "registry" ? remote.data : null;
  const pkg = useMemo(
    () =>
      detail
        ? registryPackage(
            detail,
            rows?.find((row) => row.name === detail.name),
          )
        : listed,
    [detail, listed, rows],
  );
  return {
    ...marketplace,
    pkg,
    isLoading: marketplace.isLoading || (!pkg && remote.isFetching),
    /** The registry did not say whether it has this name. */
    registryError: pkg ? null : remote.error,
    retryRegistry: () => void remote.refetch(),
  };
}

export const INSTALL_NEEDS_ADMIN = "An admin can install it";

/** The server refuses every other caller. The registry also needs the right to grant. */
export function useMayInstall(pkg: MarketplacePackage | undefined): boolean {
  const mayWrite = useCan("extension.write");
  const mayGrant = useCan("extension.grant");
  return mayWrite && (mayGrant || pkg?.origin !== "registry");
}

export function accessSummary(pkg: MarketplacePackage): string {
  if (pkg.installed?.legacy) return "Runs with Lead rights";
  if (pkg.permissionsAfterInstall && !pkg.installed) return "Permissions after install";
  // The listing describes the catalog content. Nothing proves that this install is that content.
  if (!pkg.operations || (pkg.installed && !pkg.installed.confirmed)) return "See its permissions";
  const count = pkg.operations.length;
  if (count === 0) return "No permission needed";
  return `${count} permission${count === 1 ? "" : "s"}`;
}

/** Short labels for the permission list. The full text of each operation stays one tap away. */
const OPERATION_LABELS: Record<string, string> = {
  "db-query": "Read the swarm database",
  "get-config": "Read configuration, secrets masked",
  "get-tasks": "Read every task",
  "slack-post": "Post to Slack",
  "task-content-read": "Read the full content of every task",
  "system-one-decide": "Ask System One for a decision",
  "send-task": "Send tasks to any agent, Lead included",
  "get-task-details": "Read the tasks it sent",
  "list-workflows": "List its own workflows",
  "get-workflow": "Read its own workflows",
  "list-workflow-runs": "List its own workflow runs",
  "get-workflow-run": "Read its own workflow runs",
  "script-run": "Run its own scripts from a hook",
};

const SHARED_STATE_PREFIX = "kv-namespace:";

/** The short label of an operation, or undefined when the full text must show. */
export function operationLabel(operation: string): string | undefined {
  if (operation.startsWith(SHARED_STATE_PREFIX)) {
    return `Use shared state ${operation.slice(SHARED_STATE_PREFIX.length)}`;
  }
  return OPERATION_LABELS[operation];
}

/** What no grant ever opens to an extension (`EXTENSION_DENIED_OPERATIONS`), in plain words. */
export const NEVER_ALLOWED = [
  "Read stored secrets or change configuration",
  "Manage people, roles or API keys",
  "Install, change or grant extensions",
  "Write scripts, workflows, schedules, skills, apps or pages",
  "Create, archive or delete Slack channels",
];

const CATEGORY_HUES: Record<string, number> = {
  Slack: 305,
  Guardrails: 28,
  Operations: 152,
  Reporting: 252,
  Notifications: 200,
  Governance: 340,
  Growth: 265,
};

/** The color of an extension, as an oklch hue. One hue per category, moved a little by the name. */
export function packageHue(pkg: Pick<MarketplacePackage, "name" | "category">): number {
  let hash = 0;
  for (const char of pkg.name) hash = (hash * 31 + char.charCodeAt(0)) % 997;
  return ((CATEGORY_HUES[pkg.category] ?? 70) + (hash % 25) - 12 + 360) % 360;
}

/** Other extensions of the same category, then the rest, for a "Related" block. */
export function relatedPackages(
  pkg: MarketplacePackage,
  all: MarketplacePackage[],
  count = 4,
): MarketplacePackage[] {
  const others = all.filter((entry) => entry.name !== pkg.name);
  const same = others.filter((entry) => entry.category === pkg.category);
  const rest = others.filter((entry) => entry.category !== pkg.category);
  return [...same, ...rest].slice(0, count);
}
