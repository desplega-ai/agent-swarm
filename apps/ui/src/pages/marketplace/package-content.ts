import { useEffect, useMemo, useState } from "react";
import { parse } from "yaml";
import { useExtension } from "@/api/hooks/use-extensions";
import type { ExtensionLiveAsset, ExtensionManifest, WorkflowDefinition } from "@/api/types";
import type { MarketplacePackage } from "./marketplace-data";

/** The manifest and the files of one extension version. */
interface PackageFiles {
  manifest: ExtensionManifest;
  files: Record<string, string>;
}

type BundledCatalog = Record<string, PackageFiles>;

/** The extensions of this release, as the server embeds them. Loaded on the first extension page. */
let bundledCatalog: Promise<BundledCatalog> | undefined;
function loadBundledCatalog(): Promise<BundledCatalog> {
  bundledCatalog ??= import("../../../../../src/extensions/catalog.generated.json").then(
    (module) => module.default as unknown as BundledCatalog,
  );
  return bundledCatalog;
}

function useBundledFiles(name: string | undefined): PackageFiles | null | undefined {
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
  /** Null for a registry extension that is not installed: its code is not here yet. */
  source: string | null;
  /** What the publisher says that the hook does. */
  summary?: string;
  /** The code is the hook file that this release ships under this name. */
  bundled: boolean;
}

export type PackageItem = { name: string; description: string } & (
  | { kind: "script" | "app" | "agent profile"; file: string; source: string }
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
  { manifest, files }: PackageFiles,
  release?: PackageFiles | null,
): PackageHook[] {
  const file = manifest.assets.hooks;
  const source = file ? files[file] : undefined;
  if (!file || !source) return [];
  const releaseFile = release?.manifest.assets.hooks;
  const bundled = releaseFile !== undefined && release?.files[releaseFile] === source;
  // The parameter of the extension function has any name: `api.on(...)`, `hooks.on(...)`.
  const events = [...source.matchAll(/\.on\(\s*["'`]((?:pre|post)\.[\w.]+)["'`]/g)].map(
    (match) => match[1] ?? UNKNOWN_HOOK_EVENT,
  );
  const unique = events.length > 0 ? [...new Set(events)] : [UNKNOWN_HOOK_EVENT];
  return unique.map((event) => ({ event, file, source, bundled }));
}

/** What the extension adds to the swarm, read from its manifest and its files. */
export function packageItems({ manifest, files }: PackageFiles): PackageItem[] {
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
          edges: definition?.edges ?? [],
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

/** What a registry extension adds, as the registry lists it: names and texts, no code. */
function listedContent(listed: NonNullable<MarketplacePackage["listed"]>): PackageContent {
  return {
    hooks: listed.events.map((event) => ({
      event,
      file: "",
      source: null,
      summary: listed.hooks?.find((hook) => hook.event === event)?.summary,
      bundled: false,
    })),
    items: [],
  };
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
  /** An installed extension whose details did not load. */
  failed: boolean;
  retry: () => void;
}

/**
 * The hooks and the items of an extension. An installed extension reads them from the server. For
 * another one they come from the files of this release, when they are of the same version.
 */
export function usePackageContent(pkg: MarketplacePackage | undefined): PackageDetailData {
  const installed = useExtension(pkg?.installed?.id);
  // The files of this release also say whether installed hook code is the code that it ships.
  const bundled = useBundledFiles(pkg?.name);
  const failed = Boolean(pkg?.installed) && installed.isError && !installed.data;
  const listed = pkg?.installed ? null : pkg?.listed;
  const source = pkg?.installed ? (failed ? null : installed.data) : bundled;
  const current =
    source && !pkg?.installed && source.manifest.version !== pkg?.version ? null : source;
  const content = useMemo(() => {
    if (listed) return listedContent(listed);
    if (!current) return current;
    // The hook examples depend on the release files: the content waits for them.
    if (bundled === undefined) return undefined;
    return { hooks: packageHooks(current, bundled), items: packageItems(current) };
  }, [current, bundled, listed]);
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
  return { content, grants, apps, failed, retry: () => void installed.refetch() };
}
