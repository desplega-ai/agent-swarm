import type { ColDef, ICellRendererParams } from "ag-grid-community";
import { Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { RuntimeGrantsMissingError } from "@/api/client";
import {
  useActivateExtensionVersion,
  useCancelExtensionRequests,
  useDeleteExtension,
  useDisableExtension,
  useEnableExtension,
  useExtension,
  useExtensionRuns,
  useExtensionTypeDefs,
  useExtensionVersions,
  usePatchExtension,
} from "@/api/hooks/use-extensions";
import type {
  Extension,
  ExtensionIdentityMode,
  ExtensionLiveAsset,
  ExtensionLiveAssetKind,
  ExtensionManifest,
  ExtensionRun,
  ExtensionStatus,
  ExtensionVersion,
} from "@/api/types";
import { ScriptSourceEditor } from "@/components/scripts/script-source-editor";
import { CollapsibleDescription } from "@/components/shared/collapsible-description";
import { DataGrid } from "@/components/shared/data-grid";
import { MetaItems } from "@/components/shared/meta-items";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { InfoRow } from "@/components/ui/info-row";
import { InfoTip } from "@/components/ui/info-tip";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { useCanSeeHref } from "@/lib/command-palette/routes-context";
import { assetHref } from "@/lib/managed-assets";
import { autoGrantedSentence, versionRunsAs } from "@/lib/runtime-operations";
import { describeCron, formatInterval } from "@/lib/schedule-format";
import { formatSmartTime } from "@/lib/utils";
import { SetupNote } from "@/pages/marketplace/setup-note";
import { GrantsMissingDialog, RuntimeAccessCard } from "./extension-runtime-access";
import { ExtensionSetupCard } from "./extension-setup-card";

/** Status to badge variant. `error` and `auto-disabled` both need attention. */
export function statusBadgeVariant(
  status: ExtensionStatus,
): "default" | "secondary" | "destructive" | "outline" {
  if (status === "enabled") return "default";
  if (status === "error" || status === "auto-disabled") return "destructive";
  return "outline";
}

/** "v1 active, v2 not active yet, 3 failures in a row": only what applies. */
function sheetSummary(extension: Extension): string {
  const failures = extension.consecutiveFailures;
  return [
    `v${extension.activeVersion} active`,
    extension.version === extension.activeVersion ? null : `v${extension.version} not active yet`,
    failures > 0 ? `${failures} failure${failures === 1 ? "" : "s"} in a row` : null,
  ]
    .filter(Boolean)
    .join(", ");
}

/** Bundle paths Monaco should render as TypeScript; anything else shows as plain text. */
const TS_FILE = /\.(?:[cm]?[jt]sx?)$/;

/** Version history for one bundle, with the activate action on each row. */
function VersionsGrid({
  versions,
  activeVersion,
  installMode,
  busy,
  onActivate,
}: {
  versions: ExtensionVersion[];
  activeVersion: number;
  /** `identityMode` of the installation: a principal one runs every version as itself. */
  installMode: ExtensionIdentityMode | undefined;
  busy: boolean;
  onActivate: (version: number) => void;
}) {
  const columnDefs = useMemo<ColDef<ExtensionVersion>[]>(
    () => [
      {
        headerName: "Version",
        field: "version",
        width: 150,
        suppressSizeToFit: true,
        cellRenderer: (p: ICellRendererParams<ExtensionVersion>) =>
          p.data ? (
            <span className="font-mono text-xs">
              v{p.data.version}
              {p.data.version === activeVersion && (
                <Badge variant="outline" size="tag" className="ml-2">
                  active
                </Badge>
              )}
            </span>
          ) : null,
      },
      {
        headerName: "Runs as",
        colId: "identityMode",
        width: 130,
        suppressSizeToFit: true,
        cellRenderer: (p: ICellRendererParams<ExtensionVersion>) => (
          <span className="text-xs text-muted-foreground">
            {p.data ? versionRunsAs(installMode, p.data.identityMode) : null}
          </span>
        ),
      },
      {
        headerName: "Changed",
        field: "changedAt",
        width: 160,
        suppressSizeToFit: true,
        cellRenderer: (p: ICellRendererParams<ExtensionVersion>) => (
          <span className="text-xs text-muted-foreground">
            {p.data ? formatSmartTime(p.data.changedAt) : null}
          </span>
        ),
      },
      {
        headerName: "Reason",
        field: "changeReason",
        flex: 1,
        minWidth: 200,
        cellRenderer: (p: ICellRendererParams<ExtensionVersion>) => (
          <span className="text-xs text-muted-foreground">{p.data?.changeReason || "—"}</span>
        ),
      },
      {
        headerName: "Action",
        colId: "action",
        width: 120,
        suppressSizeToFit: true,
        sortable: false,
        cellClass: "ag-right-aligned-cell",
        headerClass: "ag-right-aligned-header",
        cellRenderer: (p: ICellRendererParams<ExtensionVersion>) =>
          p.data ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy || p.data.version === activeVersion}
              onClick={(e) => {
                e.stopPropagation();
                if (p.data) onActivate(p.data.version);
              }}
            >
              Activate
            </Button>
          ) : null,
      },
    ],
    [activeVersion, installMode, busy, onActivate],
  );

  return (
    <DataGrid
      rowData={versions}
      columnDefs={columnDefs}
      domLayout="autoHeight"
      pagination={false}
      emptyMessage="No versions yet."
    />
  );
}

const FAILED_RUN_ACTIONS: string[] = ["error", "timeout", "load-error"];

/** Tail of the extension run log. */
function RunLogGrid({ runs }: { runs: ExtensionRun[] }) {
  const columnDefs = useMemo<ColDef<ExtensionRun>[]>(
    () => [
      {
        headerName: "When",
        field: "createdAt",
        width: 150,
        suppressSizeToFit: true,
        cellRenderer: (p: ICellRendererParams<ExtensionRun>) => (
          <span className="text-xs text-muted-foreground whitespace-nowrap">
            {p.data ? formatSmartTime(p.data.createdAt) : null}
          </span>
        ),
      },
      {
        headerName: "Event",
        field: "event",
        width: 200,
        suppressSizeToFit: true,
        cellClass: "font-mono text-xs",
      },
      {
        headerName: "Action",
        field: "action",
        width: 140,
        suppressSizeToFit: true,
        cellRenderer: (p: ICellRendererParams<ExtensionRun>) =>
          p.data && FAILED_RUN_ACTIONS.includes(p.data.action) ? (
            <Badge variant="destructive" size="tag">
              {p.data.action}
            </Badge>
          ) : (
            <span className="text-xs text-muted-foreground">{p.data?.action}</span>
          ),
      },
      {
        headerName: "Duration",
        field: "durationMs",
        width: 120,
        suppressSizeToFit: true,
        cellClass: "ag-right-aligned-cell font-mono text-xs",
        headerClass: "ag-right-aligned-header",
        valueFormatter: (p) => (p.value == null ? "—" : `${p.value} ms`),
      },
      {
        headerName: "Agent",
        field: "agentId",
        width: 120,
        suppressSizeToFit: true,
        cellRenderer: (p: ICellRendererParams<ExtensionRun>) => (
          <span className="font-mono text-xs text-muted-foreground" title={p.data?.agentId ?? ""}>
            {p.data?.agentId ? p.data.agentId.slice(0, 8) : "—"}
          </span>
        ),
      },
      {
        headerName: "Subject",
        field: "subject",
        flex: 1,
        minWidth: 180,
        cellRenderer: (p: ICellRendererParams<ExtensionRun>) => (
          <span className="text-xs text-muted-foreground break-all">{p.data?.subject || "—"}</span>
        ),
      },
      {
        headerName: "Message",
        field: "message",
        flex: 1,
        minWidth: 200,
        cellRenderer: (p: ICellRendererParams<ExtensionRun>) => (
          <span className="text-xs text-muted-foreground break-all">{p.data?.message || "—"}</span>
        ),
      },
    ],
    [],
  );

  return (
    <DataGrid
      rowData={runs}
      columnDefs={columnDefs}
      domLayout="autoHeight"
      pagination={false}
      emptyMessage="No runs yet."
    />
  );
}

/**
 * Read-only viewer over the active snapshot's files. The hooks entry opens
 * first; `.ts`/`.js` files get Monaco, anything else renders as plain text.
 */
function BundleFiles({
  files,
  hooksPath,
  typeDefs,
}: {
  files: Record<string, string>;
  hooksPath?: string;
  typeDefs?: { sdkTypes: string; stdlibTypes: string };
}) {
  const paths = useMemo(
    () =>
      Object.keys(files).sort((a, b) =>
        a === hooksPath ? -1 : b === hooksPath ? 1 : a.localeCompare(b),
      ),
    [files, hooksPath],
  );
  const [selected, setSelected] = useState<string | null>(null);
  const current = selected && selected in files ? selected : (paths[0] ?? null);

  if (!current) return <p className="text-sm text-muted-foreground">No files in this extension.</p>;

  const source = files[current] ?? "";
  // Size the viewer to its content (18px lines + padding),
  // capped at 70dvh, instead of a fixed 360px box nested inside the sheet's scroller.
  const contentHeight = source.split("\n").length * 18 + 16;
  const viewerHeight = `min(70dvh, ${contentHeight}px)`;
  return (
    <div className="flex flex-col gap-3">
      {paths.length > 1 && (
        <div className="flex flex-wrap gap-1.5">
          {paths.map((path) => (
            <Button
              key={path}
              type="button"
              size="sm"
              variant={path === current ? "secondary" : "ghost"}
              className="font-mono text-xs"
              onClick={() => setSelected(path)}
            >
              {path}
            </Button>
          ))}
        </div>
      )}
      {TS_FILE.test(current) ? (
        <ScriptSourceEditor
          source={source}
          typeDefs={current === hooksPath ? typeDefs : undefined}
          readOnly
          height={viewerHeight}
        />
      ) : (
        <pre className="max-h-[70dvh] overflow-auto rounded-md bg-muted/40 p-3 font-mono text-xs whitespace-pre-wrap">
          {source}
        </pre>
      )}
    </div>
  );
}

/** Scripts, schedules, skills, and workflows the manifest declares. */
function ManifestAssets({ assets }: { assets: ExtensionManifest["assets"] }) {
  const scripts = assets.scripts ?? [];
  const schedules = assets.schedules ?? [];
  const skills = assets.skills ?? [];
  const workflows = assets.workflows ?? [];
  if (
    scripts.length === 0 &&
    schedules.length === 0 &&
    skills.length === 0 &&
    workflows.length === 0
  ) {
    return (
      <p className="text-sm text-muted-foreground">
        This extension adds no scripts, schedules, skills or workflows.
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-4">
      {scripts.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <h4 className="text-xs font-medium text-muted-foreground">Scripts</h4>
          <ul className="flex flex-col gap-1.5">
            {scripts.map((script) => (
              <li key={script.name} className="text-sm">
                <MetaItems
                  className="font-mono"
                  items={[
                    script.name,
                    <span key="file" className="text-xs text-muted-foreground">
                      {script.file}
                    </span>,
                  ]}
                />
                <div className="text-xs text-muted-foreground">{script.description}</div>
              </li>
            ))}
          </ul>
        </div>
      )}
      {schedules.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <h4 className="text-xs font-medium text-muted-foreground">Schedules</h4>
          <ul className="flex flex-col gap-1.5">
            {schedules.map((schedule) => {
              const cadence = schedule.cronExpression
                ? describeCron(schedule.cronExpression)
                : schedule.intervalMs
                  ? `Every ${formatInterval(schedule.intervalMs)}`
                  : "No times set";
              return (
                <li key={schedule.name} className="text-sm">
                  <span className="font-mono">{schedule.name}</span>
                  <MetaItems
                    className="text-xs text-muted-foreground"
                    items={[
                      <span key="script">
                        Runs <span className="font-mono">{schedule.script}</span>
                      </span>,
                      cadence,
                      schedule.cronExpression && (
                        <code key="cron" className="font-mono">
                          {schedule.cronExpression}
                        </code>
                      ),
                      schedule.timezone,
                    ]}
                  />
                  {schedule.description && (
                    <div className="text-xs text-muted-foreground">{schedule.description}</div>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {skills.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <h4 className="text-xs font-medium text-muted-foreground">Skills</h4>
          <ul className="flex flex-col gap-1.5 font-mono text-sm">
            {skills.map(({ dir }) => (
              <li key={dir}>{dir.split("/").pop()}</li>
            ))}
          </ul>
        </div>
      )}
      {workflows.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <h4 className="text-xs font-medium text-muted-foreground">Workflows</h4>
          <ul className="flex flex-col gap-1.5 font-mono text-sm">
            {workflows.map(({ file }) => (
              <li key={file}>{file}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

const ASSET_KIND_ORDER: ExtensionLiveAssetKind[] = [
  "script",
  "schedule",
  "workflow",
  "skill",
  "agent-profile",
  "page",
  "app",
];
const ASSET_KIND_HEADING: Record<ExtensionLiveAssetKind, string> = {
  script: "Scripts",
  schedule: "Schedules",
  workflow: "Workflows",
  skill: "Skills",
  "agent-profile": "Agent profiles",
  page: "Pages",
  app: "Apps",
};

/**
 * The assets the extension tracks now, each linked to its own page, with its
 * state: managed (the extension updates it) or detached (the user's).
 */
function LiveAssets({ assets }: { assets: ExtensionLiveAsset[] }) {
  const canSeeHref = useCanSeeHref();
  if (assets.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">This extension manages no assets right now.</p>
    );
  }
  return (
    <div data-testid="extension-assets" className="flex flex-col gap-4">
      {ASSET_KIND_ORDER.map((kind) => {
        const ofKind = assets.filter((asset) => asset.kind === kind);
        if (ofKind.length === 0) return null;
        return (
          <div key={kind} className="flex flex-col gap-1.5">
            <h4 className="text-xs font-medium text-muted-foreground">
              {ASSET_KIND_HEADING[kind]}
            </h4>
            <ul className="flex flex-col gap-1.5">
              {ofKind.map((asset) => {
                // An agent profile has no page of its own yet.
                const href =
                  asset.kind === "agent-profile" ? null : assetHref(asset.kind, asset.id);
                return (
                  <li
                    key={asset.id}
                    data-testid="extension-asset"
                    className="flex min-w-0 items-center gap-2 text-sm"
                  >
                    {href && canSeeHref(href) ? (
                      <Link
                        to={href}
                        className="min-w-0 truncate font-mono underline-offset-2 hover:underline"
                      >
                        {asset.name}
                      </Link>
                    ) : (
                      <span className="min-w-0 truncate font-mono">{asset.name}</span>
                    )}
                    {asset.state === "managed" ? (
                      <span className="text-xs text-muted-foreground">Managed</span>
                    ) : (
                      <Badge
                        variant="secondary"
                        size="tag"
                        title="Detached or edited. It is yours, and upgrades skip it."
                      >
                        detached
                      </Badge>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}
      <p className="text-xs text-muted-foreground">
        The extension updates its managed assets. A detached asset is yours: upgrades skip it, and
        deleting the extension keeps it.
      </p>
    </div>
  );
}

/**
 * One installed extension: its manifest and the active snapshot's files
 * (read-only — bundles come from the catalog, see `/settings/extensions/new`),
 * enable/disable, priority and config, the version list, and the tail of the
 * run log. Rendered by {@link ExtensionDetailSheet}.
 */
export function ExtensionDetail({
  extensionId,
  active,
  onDeleted,
  actionsSlot,
}: {
  extensionId: string;
  /** Sheet-header node the Delete/Enable buttons portal into; inline when absent. */
  actionsSlot?: HTMLElement | null;
  /** False while the sheet closes: render cached data, fetch nothing. */
  active: boolean;
  onDeleted: () => void;
}) {
  const patch = usePatchExtension(extensionId);
  const enable = useEnableExtension(extensionId);
  const disable = useDisableExtension(extensionId);
  const activate = useActivateExtensionVersion(extensionId);
  const remove = useDeleteExtension(extensionId);

  // Stop fetching once a delete starts: its success drops these caches, and a
  // still-enabled observer would re-create them and poll the 404.
  const live = active && !remove.isPending && !remove.isSuccess;
  const { data: bundle, isLoading, error, refetch } = useExtension(extensionId, { enabled: live });
  const { data: versions } = useExtensionVersions(extensionId, { enabled: live });
  const { data: runs } = useExtensionRuns(extensionId, { enabled: live });
  const { data: typeDefsText } = useExtensionTypeDefs();

  const [priority, setPriority] = useState("0");
  const [configText, setConfigText] = useState("{}");
  const [configDirty, setConfigDirty] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // An activation refused for missing runtime grants: the dialog lists them.
  const [grantsMissing, setGrantsMissing] = useState<{
    version: number;
    operations: string[];
    granted: string[];
    ungranted: string[];
  } | null>(null);
  // The extension query refetches on mount and focus; only adopt server state when the
  // stored bundle actually changed, otherwise a refetch would discard edits.
  const loadedKey = useRef<string | null>(null);

  useEffect(() => {
    if (!bundle) return;
    const key = `${bundle.extension.id}:${bundle.extension.contentHash}`;
    if (loadedKey.current === key) return;
    loadedKey.current = key;
    setPriority(String(bundle.extension.priority));
    if (!configDirty) setConfigText(bundle.extension.configJson || "{}");
  }, [bundle, configDirty]);

  // ScriptSourceEditor registers whatever it is given as the Monaco SDK extra
  // lib; the extension `.d.ts` declares its own `swarm-extension` module, so it
  // stands alone and needs no stdlib blob.
  const typeDefs = useMemo(
    () => (typeDefsText ? { sdkTypes: typeDefsText, stdlibTypes: "" } : undefined),
    [typeDefsText],
  );

  if (isLoading) {
    return (
      <div className="flex flex-col gap-6" aria-busy="true">
        <Skeleton className="h-64 rounded-xl" />
        <Skeleton className="h-32 rounded-xl" />
        <Skeleton className="h-48 rounded-xl" />
      </div>
    );
  }

  if (!bundle) {
    // Deleted: the cache entry is gone and the sheet is sliding out.
    if (!live) return null;
    return (
      <Alert variant="destructive">
        <AlertDescription>
          {error
            ? error instanceof Error
              ? error.message
              : String(error)
            : "Extension not found."}
        </AlertDescription>
      </Alert>
    );
  }

  const { extension, manifest, files } = bundle;

  function parseConfig(): Record<string, unknown> | null {
    const text = configText.trim();
    if (!text) return {};
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        setSaveError("Config must be a JSON object.");
        return null;
      }
      return parsed as Record<string, unknown>;
    } catch (err) {
      setSaveError(`Config is not valid JSON: ${(err as Error).message}`);
      return null;
    }
  }

  function handleSaveSettings() {
    setSaveError(null);
    const config = configDirty ? parseConfig() : undefined;
    if (configDirty && !config) return;
    patch.mutate(
      { priority: Number(priority) || 0, ...(config ? { config } : {}) },
      {
        onSuccess: () => setConfigDirty(false),
        onError: (err) => setSaveError(err instanceof Error ? err.message : String(err)),
      },
    );
  }

  function handleDelete() {
    setSaveError(null);
    remove.mutate(undefined, {
      onSuccess: (result) => {
        const deleted = result.assets?.deleted.length ?? 0;
        const detached = result.assets?.detached.length ?? 0;
        const parts = [
          deleted > 0 ? `${deleted} asset${deleted === 1 ? "" : "s"} deleted` : null,
          detached > 0 ? `${detached} detached` : null,
        ].filter((part): part is string => part !== null);
        toast.success(`Deleted ${extension.name}`, {
          description: parts.length > 0 ? parts.join(", ") : undefined,
        });
        onDeleted();
      },
      onError: (err) => setSaveError(err.message),
    });
  }

  function activateVersion(version: number, force = false) {
    loadedKey.current = null;
    activate.mutate(
      { version, force },
      {
        onSuccess: (result) => {
          setGrantsMissing(null);
          // An admin's activation grants what the code uses in the same step: say what.
          const granted = autoGrantedSentence(result.autoGranted);
          const skipped = result.autoGrantSkipped ?? null;
          toast.success(`Activated v${version}`, {
            description: [granted, skipped].filter(Boolean).join(" ") || undefined,
          });
        },
        onError: (err) => {
          if (err instanceof RuntimeGrantsMissingError) {
            setGrantsMissing({
              version: err.version,
              operations: err.operations,
              granted: err.granted,
              ungranted: err.ungranted,
            });
            return;
          }
          setGrantsMissing(null);
          setSaveError(err.message);
        },
      },
    );
  }

  const busy =
    patch.isPending ||
    enable.isPending ||
    disable.isPending ||
    activate.isPending ||
    remove.isPending;

  // Delete/Enable move into the sheet header (no row of their own)
  const actions = (
    <div className="flex flex-wrap items-center justify-end gap-2">
      <Button
        type="button"
        size="sm"
        variant="destructive-outline"
        disabled={busy}
        aria-label="Delete extension"
        onClick={() => setConfirmDelete(true)}
      >
        <Trash2 className="h-4 w-4" />
        <span className="hidden sm:inline">Delete</span>
      </Button>
      {extension.enabled ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() =>
            disable.mutate(undefined, {
              onError: (err) => setSaveError(err.message),
            })
          }
        >
          Disable
        </Button>
      ) : (
        <Button
          type="button"
          size="sm"
          disabled={busy}
          onClick={() =>
            enable.mutate(undefined, {
              onError: (err) => setSaveError(err.message),
            })
          }
        >
          Enable
        </Button>
      )}
    </div>
  );

  return (
    <div className="flex flex-col gap-6">
      {actionsSlot ? createPortal(actions, actionsSlot) : actions}

      {saveError && (
        <Alert variant="destructive">
          <AlertDescription>{saveError}</AlertDescription>
        </Alert>
      )}

      {extension.lastError && (
        <Alert variant="destructive">
          <AlertDescription className="font-mono text-[11px] break-all">
            {extension.lastError}
          </AlertDescription>
        </Alert>
      )}

      {extension.enabled ? null : <SetupNote setup={bundle.setup} onRetry={() => void refetch()} />}

      {bundle.setupState && (
        <ExtensionSetupCard extension={extension} setupState={bundle.setupState} />
      )}

      {bundle.runtimeOperations && (
        <RuntimeAccessCard
          extension={extension}
          active={bundle.runtimeOperations.active}
          staged={bundle.runtimeOperations.staged}
          stagedIdentityMode={
            versions?.find((row) => row.version === bundle.runtimeOperations?.staged?.version)
              ?.identityMode
          }
          busy={busy}
          onActivate={(version) => activateVersion(version)}
        />
      )}

      {/* Tighter Bundle card on a phone (less chrome above the source) */}
      <Card className="max-sm:gap-4 max-sm:py-4">
        <CardHeader className="max-sm:px-4">
          <CardTitle>Extension</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-4 max-sm:px-4">
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
            <InfoRow label="Manifest version">
              <span className="font-mono text-xs">{manifest.version}</span>
            </InfoRow>
            <InfoRow label="Runtime">
              <span className="font-mono text-xs">{manifest.runtime}</span>
            </InfoRow>
            <InfoRow label="Hooks file">
              <span className="font-mono text-xs break-all">{manifest.assets.hooks ?? "None"}</span>
            </InfoRow>
            <InfoRow label="Author">{manifest.author || "Not set"}</InfoRow>
          </div>
          {/* Description clamped to 2 lines with "Show more" */}
          {manifest.description && (
            <InfoRow label="Description">
              <CollapsibleDescription
                text={manifest.description}
                collapsedClassName="line-clamp-2"
              />
            </InfoRow>
          )}
          {manifest.homepage && (
            <InfoRow label="Homepage">
              <a
                href={manifest.homepage}
                target="_blank"
                rel="noreferrer"
                className="break-all underline underline-offset-2"
              >
                {manifest.homepage}
              </a>
            </InfoRow>
          )}
          <BundleFiles files={files} hooksPath={manifest.assets.hooks} typeDefs={typeDefs} />
          <p className="text-xs text-muted-foreground">
            To get a newer version, reinstall it from the{" "}
            <Link to="/settings/extensions/new" className="underline underline-offset-2">
              extension catalog
            </Link>
            .
          </p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Assets</CardTitle>
        </CardHeader>
        <CardContent>
          {bundle.assets ? (
            <LiveAssets assets={bundle.assets} />
          ) : (
            <ManifestAssets assets={manifest.assets} />
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Settings</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5 max-w-[160px]">
            <Label htmlFor="ext-priority">Priority</Label>
            <Input
              id="ext-priority"
              type="number"
              value={priority}
              onChange={(e) => setPriority(e.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center gap-1.5">
              <Label htmlFor="ext-config">Config (JSON)</Label>
              <InfoTip content="Stored secrets show as placeholders. The server checks the config when you enable the extension." />
            </div>
            <Textarea
              id="ext-config"
              value={configText}
              rows={6}
              className="font-mono text-xs"
              aria-describedby="ext-config-note"
              onChange={(e) => {
                setConfigText(e.target.value);
                setConfigDirty(true);
              }}
            />
            <p id="ext-config-note" className="text-xs text-muted-foreground">
              Saving replaces the whole object.
            </p>
          </div>
          <div className="flex justify-end">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={handleSaveSettings}
            >
              Save settings
            </Button>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Versions</CardTitle>
        </CardHeader>
        <CardContent>
          <VersionsGrid
            versions={versions ?? []}
            activeVersion={extension.activeVersion}
            installMode={extension.identityMode}
            busy={busy}
            onActivate={(version) => activateVersion(version)}
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Run log</CardTitle>
        </CardHeader>
        <CardContent>
          {(runs?.length ?? 0) === 0 ? (
            <p className="text-sm text-muted-foreground">
              No runs yet. Entries appear once an enabled extension handles an event.
            </p>
          ) : (
            <RunLogGrid runs={runs ?? []} />
          )}
        </CardContent>
      </Card>

      <GrantsMissingDialog
        extensionId={extension.id}
        missing={grantsMissing}
        versions={versions ?? []}
        busy={activate.isPending}
        onActivate={(version, force) => activateVersion(version, force)}
        onClose={() => setGrantsMissing(null)}
      />

      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {extension.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              Removes the extension and everything it installed. Items edited since install, and
              apps or pages that hold data, are kept and detached. You can reinstall it from the
              catalog.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                setConfirmDelete(false);
                handleDelete();
              }}
            >
              Delete extension
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/**
 * Focus handling for a sheet opened without a SheetTrigger, where Radix would
 * return focus to <body> on close. Spread `contentProps` on SheetContent. Open focuses the panel itself (not its first
 * button, Delete or Install) and remembers what had focus; close returns there,
 * or to `fallback()` when nothing did (deep link) or it left the page.
 * `forgetOpener()` sends the next close to `fallback()` even while the opener
 * is still in the DOM, as a deleted card is until the list refetch lands.
 */
export function useSheetFocus(fallback: () => HTMLElement | null) {
  const opener = useRef<HTMLElement | null>(null);
  const forgetOpener = () => {
    opener.current = null;
  };
  const contentProps = {
    onOpenAutoFocus(event: Event) {
      const active = document.activeElement;
      opener.current = active instanceof HTMLElement && active !== document.body ? active : null;
      event.preventDefault();
      if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus();
    },
    onCloseAutoFocus(event: Event) {
      event.preventDefault();
      const target = opener.current?.isConnected ? opener.current : fallback();
      opener.current = null;
      target?.focus();
    },
  };
  return { contentProps, forgetOpener };
}

/**
 * Right-side sheet over the installed-extensions grid. Open while
 * `extensionId` is set; the route `/settings/extensions/:id` drives it, so
 * deep links land on the grid with this sheet open. Full width on small
 * screens. `focusFallback` names where focus goes on close when the opener is
 * gone, or always once the extension was deleted.
 */
export function ExtensionDetailSheet({
  extensionId,
  onClose,
  focusFallback,
}: {
  extensionId: string | null;
  onClose: (deleted: boolean) => void;
  focusFallback: (extensionId: string, deleted: boolean) => HTMLElement | null;
}) {
  const open = !!extensionId;
  // Keep the last id so the body stays rendered while the sheet animates
  // closed; its queries stop with `open`, so a closed or deleted extension is
  // never polled.
  const [shownId, setShownId] = useState(extensionId);
  const deleted = useRef(false);
  if (extensionId && extensionId !== shownId) {
    setShownId(extensionId);
    deleted.current = false;
  }
  // Cache reader only: the body's query owns fetching and polling.
  const { data: bundle } = useExtension(shownId ?? undefined, { enabled: false });
  const extension = bundle?.extension;
  const focus = useSheetFocus(() => (shownId ? focusFallback(shownId, deleted.current) : null));
  // The header's disabled observer keeps a failing fetch retrying after the
  // body stops, so closing (or switching extensions) cancels that id's requests.
  const cancelRequests = useCancelExtensionRequests();
  // Header slot for the body's Delete/Enable buttons
  const [actionsSlot, setActionsSlot] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open || !shownId) return;
    return () => cancelRequests(shownId);
  }, [open, shownId, cancelRequests]);

  return (
    <Sheet open={open} onOpenChange={(next) => !next && onClose(false)}>
      <SheetContent className="w-full gap-0 p-0 sm:max-w-3xl" {...focus.contentProps}>
        <SheetHeader className="border-b border-border px-4 py-3 pr-12 sm:px-6 sm:py-4 sm:pr-12">
          <SheetTitle className="flex min-w-0 items-center gap-2">
            <span className="truncate font-mono">{extension?.name ?? "Extension"}</span>
            {extension && extension.status !== "enabled" && (
              <Badge variant={statusBadgeVariant(extension.status)} size="tag">
                {extension.status}
              </Badge>
            )}
          </SheetTitle>
          {/* Actions share the description row, so the name keeps the full title line */}
          <div className="flex min-w-0 items-center gap-2">
            <SheetDescription className="min-w-0 flex-1">
              {extension ? sheetSummary(extension) : "Installed extension"}
            </SheetDescription>
            <div ref={setActionsSlot} className="shrink-0" />
          </div>
        </SheetHeader>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-6">
          {shownId && (
            <ExtensionDetail
              key={shownId}
              extensionId={shownId}
              active={open}
              actionsSlot={actionsSlot}
              onDeleted={() => {
                deleted.current = true;
                focus.forgetOpener();
                onClose(true);
              }}
            />
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
