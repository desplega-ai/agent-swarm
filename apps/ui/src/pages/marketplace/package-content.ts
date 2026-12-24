import { useEffect, useMemo, useState } from "react";
import { parse } from "yaml";
import { useExtension, useRegistryExtensionContent } from "@/api/hooks/use-extensions";
import type {
  ExtensionContent,
  ExtensionLiveAsset,
  ExtensionManifest,
  WorkflowDefinition,
  WorkflowEdge,
  WorkflowNode,
} from "@/api/types";
import type { MarketplacePackage } from "./marketplace-data";

type BundledCatalog = Record<string, ExtensionContent>;

/** The extensions of this release, as the server embeds them. Loaded on the first extension page. */
let bundledCatalog: Promise<BundledCatalog> | undefined;
function loadBundledCatalog(): Promise<BundledCatalog> {
  bundledCatalog ??= import("../../../../../src/extensions/catalog.generated.json").then(
    (module) => module.default as unknown as BundledCatalog,
  );
  return bundledCatalog;
}

function useBundledFiles(name: string | undefined): ExtensionContent | null | undefined {
  const [catalog, setCatalog] = useState<BundledCatalog | null>();
  useEffect(() => {
    if (!name) return;
    let live = true;
    loadBundledCatalog().then(
      (loaded) => live && setCatalog(loaded),
      () => live && setCatalog(null),
    );
    return () => {
      live = false;
    };
  }, [name]);
  if (!name || catalog === undefined) return undefined;
  return catalog?.[name] ?? null;
}

export interface PackageHook {
  event: string;
  file: string;
  /** Undefined when the file did not load. */
  source: string | undefined;
  /** What the publisher says that the hook does. */
  summary?: string;
  /** The code is the hook file that this release ships under this name. */
  bundled: boolean;
}

export type PackageItem = { name: string; description: string } & (
  | { kind: "script" | "page" | "app" | "agent profile"; file: string; source: string }
  | {
      kind: "schedule";
      cron?: string;
      intervalMs?: number;
      timezone: string;
      target: { kind: "script" | "workflow" | "task"; name: string };
      args?: Record<string, unknown>;
    }
  | { kind: "workflow"; definition: WorkflowDefinition }
  | { kind: "skill"; markdown: string }
);

export type PackageItemKind = PackageItem["kind"];

/** The assets that the API type does not list yet. */
type ManifestAssets = ExtensionManifest["assets"] & {
  agentProfiles?: { name: string; dir: string }[];
  apps?: { file: string }[];
  pages?: { name: string; title: string; file: string; description?: string }[];
};

type ScheduleAsset = NonNullable<ExtensionManifest["assets"]["schedules"]>[number] & {
  workflow?: string;
  task?: string;
};

function scheduleTarget(schedule: ScheduleAsset) {
  if (schedule.workflow) return { kind: "workflow" as const, name: schedule.workflow };
  if (schedule.task) return { kind: "task" as const, name: schedule.task };
  return { kind: "script" as const, name: schedule.script };
}

/** The values of a file that must parse as YAML or JSON. An unreadable file gives nothing. */
function parsed(source: string | undefined): Record<string, unknown> {
  try {
    const value: unknown = parse(source ?? "");
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** `event` of a hook file whose events this dashboard cannot read from the code. */
export const UNKNOWN_HOOK_EVENT = "";

/**
 * The events that the hook code subscribes to, in the order of the code. A hook file with no
 * readable event still gives one entry, so that its code stays open to inspection.
 */
export function packageHooks(
  { manifest, files }: ExtensionContent,
  release?: ExtensionContent | null,
  listed?: MarketplacePackage["listed"],
): PackageHook[] {
  const file = manifest.assets.hooks;
  if (!file) return [];
  const source = files[file];
  const releaseFile = release?.manifest.assets.hooks;
  const bundled = releaseFile !== undefined && release?.files[releaseFile] === source;
  // The parameter of the extension function has any name: `api.on(...)`, `hooks.on(...)`.
  const inCode = [...(source ?? "").matchAll(/\.on\(\s*["'`]((?:pre|post)\.[\w.]+)["'`]/g)].map(
    (match) => match[1] ?? UNKNOWN_HOOK_EVENT,
  );
  const events = inCode.length > 0 ? inCode : (listed?.events ?? []);
  const unique = events.length > 0 ? [...new Set(events)] : [UNKNOWN_HOOK_EVENT];
  return unique.map((event) => ({
    event,
    file,
    source,
    summary: listed?.hooks?.find((hook) => hook.event === event)?.summary,
    bundled,
  }));
}

/** The edges of a workflow file, which holds only the `next` of each node (`generateEdges`). */
function edgesOf(nodes: WorkflowNode[]): WorkflowEdge[] {
  return nodes.flatMap(({ id: source, next }) => {
    const targets =
      typeof next === "string" || Array.isArray(next)
        ? [next].flat().map((target) => ["default", target] as const)
        : Object.entries(next ?? {});
    return targets.map(([sourcePort, target]) => ({
      id: `${source}→${target}:${sourcePort}`,
      source,
      target,
      sourcePort,
    }));
  });
}

/** What the extension adds to the swarm, read from its manifest and its files. */
export function packageItems({ manifest, files }: ExtensionContent): PackageItem[] {
  const assets: ManifestAssets = manifest.assets;
  return [
    ...(assets.scripts ?? []).map(
      (script): PackageItem => ({
        kind: "script",
        name: script.name,
        description: script.description,
        file: script.file,
        source: files[script.file] ?? "",
      }),
    ),
    ...(assets.schedules ?? []).map(
      (schedule): PackageItem => ({
        kind: "schedule",
        name: schedule.name,
        description: schedule.description ?? "",
        cron: schedule.cronExpression,
        intervalMs: schedule.intervalMs,
        timezone: schedule.timezone ?? "UTC",
        target: scheduleTarget(schedule),
        args: schedule.args,
      }),
    ),
    ...(assets.workflows ?? []).map(({ file }): PackageItem => {
      const workflow = parsed(files[file]);
      const definition = workflow.definition as WorkflowDefinition | undefined;
      return {
        kind: "workflow",
        name: text(workflow.name) || file,
        description: text(workflow.description),
        definition: {
          ...definition,
          nodes: definition?.nodes ?? [],
          edges: definition?.edges ?? edgesOf(definition?.nodes ?? []),
        },
      };
    }),
    ...(assets.skills ?? []).map(({ dir }): PackageItem => {
      const markdown = files[`${dir}/SKILL.md`] ?? "";
      const head = parsed(/^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown)?.[1]);
      return {
        kind: "skill",
        name: text(head.name) || dir,
        description: text(head.description),
        markdown,
      };
    }),
    ...(assets.agentProfiles ?? []).map(({ name, dir }): PackageItem => {
      const file = `${dir}/config.json`;
      const source = files[file] ?? "";
      return {
        kind: "agent profile",
        name,
        description: text(parsed(source).description),
        file,
        source,
      };
    }),
    ...(assets.pages ?? []).map(
      ({ name, title, file, description }): PackageItem => ({
        kind: "page",
        name,
        description: description ?? title,
        file,
        source: files[file] ?? "",
      }),
    ),
    ...(assets.apps ?? []).map(({ file }): PackageItem => {
      const source = files[file] ?? "";
      const app = (parsed(source).app ?? {}) as Record<string, unknown>;
      return {
        kind: "app",
        name: text(app.name) || file,
        description: text(app.description),
        file,
        source,
      };
    }),
  ];
}

export interface PackageContent {
  hooks: PackageHook[];
  items: PackageItem[];
}

export interface PackageDetailData {
  /** Undefined while it loads. Null when this dashboard has no files for this version. */
  content: PackageContent | null | undefined;
  /**
   * An installed extension: what its active version is granted, and what it calls without a
   * grant. Undefined while it loads, and for an extension that is not installed. Null when the
   * server did not give it.
   */
  grants: { granted: string[]; ungranted: string[] } | null | undefined;
  /** The apps that an installed extension has on this swarm now. */
  apps: ExtensionLiveAsset[];
  /** Why the files did not load. A registry extension can still have content then, with no code. */
  error: string | undefined;
  retry: () => void;
}

/**
 * The hooks and the items of an extension. An installed extension reads them from the server, and
 * a registry extension from the registry, through the server. For another one they come from the
 * files of this release, when they are of the same version.
 */
export function usePackageContent(pkg: MarketplacePackage | undefined): PackageDetailData {
  const installed = useExtension(pkg?.installed?.id);
  const registry = pkg?.installed ? undefined : pkg?.source.registry;
  const remote = useRegistryExtensionContent(registry);
  // The files of this release also say whether installed hook code is the code that it ships.
  const bundled = useBundledFiles(pkg?.name);
  const listed = registry ? pkg?.listed : null;
  const query = pkg?.installed ? installed : registry ? remote : null;
  const failed = query?.isError && !query.data;
  const error = !failed
    ? undefined
    : registry
      ? `The code of this extension did not load. ${remote.error?.message}`
      : "The hooks and the items of the installed version did not load.";
  const release = bundled && bundled.manifest.version !== pkg?.version ? null : bundled;
  const loaded = query ? query.data : release;
  const content = useMemo(() => {
    // The manifest still names the hooks and the items when the files are not here.
    const listing = listed?.manifest ? { manifest: listed.manifest, files: {} } : null;
    const current = failed ? listing : loaded;
    if (!current) return current;
    // The hook examples depend on the release files: the content waits for them.
    if (bundled === undefined) return undefined;
    return { hooks: packageHooks(current, bundled, listed), items: packageItems(current) };
  }, [loaded, failed, bundled, listed]);
  const grants = !pkg?.installed
    ? undefined
    : installed.data
      ? (installed.data.runtimeOperations?.active ?? null)
      : failed
        ? null
        : undefined;
  const apps = pkg?.installed
    ? (installed.data?.assets ?? []).filter((asset) => asset.kind === "app")
    : [];
  return { content, grants, apps, error, retry: () => void query?.refetch() };
}
