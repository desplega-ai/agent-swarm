import type {
  ColDef,
  ICellRendererParams,
  SuppressHeaderKeyboardEventParams,
} from "ag-grid-community";
import { Info, Trash2 } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import { toast } from "sonner";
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
import { useFeatureGate } from "@/api/hooks/use-feature-gate";
import type {
  Extension,
  ExtensionManagedAsset,
  ExtensionManifest,
  ExtensionRun,
  ExtensionScheduleAsset,
  ExtensionStatus,
  ExtensionVersion,
} from "@/api/types";
import { Spinner } from "@/components/kibo-ui/spinner";
import { ScriptSourceEditor } from "@/components/scripts/script-source-editor";
import { AgentLink } from "@/components/shared/agent-link";
import { CollapsibleDescription } from "@/components/shared/collapsible-description";
import { DataGrid } from "@/components/shared/data-grid";
import { UserChip } from "@/components/shared/user-chip";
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
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { useUserLookup } from "@/hooks/use-user-name";
import { useCanSeeHref } from "@/lib/command-palette/routes-context";
import { assetHref, MANAGED_ASSETS_MIN_VERSION } from "@/lib/managed-assets";
import { describeCron, formatInterval } from "@/lib/schedule-format";
import { useCan, useCanRequest } from "@/lib/use-can";
import { cn, formatSmartTime } from "@/lib/utils";
import { ExtensionReplacements } from "./extension-replacements";

/** Status to badge variant. `error` and `auto-disabled` both need attention. */
export function statusBadgeVariant(
  status: ExtensionStatus,
): "default" | "secondary" | "destructive" | "outline" {
  if (status === "enabled") return "default";
  if (status === "error" || status === "auto-disabled") return "destructive";
  return "outline";
}

/**
 * "Built-in" for a package that ships with the server, plus "Required" when
 * the swarm needs it. Older APIs send neither flag and show no badge.
 */
export function BuiltinBadges({ extension }: { extension: Extension }) {
  if (extension.source !== "builtin" && extension.required !== true) return null;
  return (
    <>
      {extension.source === "builtin" && (
        <Badge variant="outline" size="tag" data-testid="extension-builtin-badge">
          Built-in
        </Badge>
      )}
      {extension.required === true && (
        <Badge variant="outline" size="tag" data-testid="extension-required-badge">
          Required
        </Badge>
      )}
    </>
  );
}

/** "a, b" for a list of operations, "None" for an empty one. Older APIs send no list: null. */
export function formatOperations(operations: readonly string[] | undefined): string | null {
  if (!operations) return null;
  return operations.length > 0 ? operations.join(", ") : "None";
}

/** Bundle paths Monaco should render as TypeScript; anything else shows as plain text. */
const TS_FILE = /\.(?:[cm]?[jt]sx?)$/;

/** Version history for one bundle, with the activate action on each row. */
function VersionsGrid({
  versions,
  activeVersion,
  busy,
  showOperations,
  canActivate,
  onActivate,
}: {
  versions: ExtensionVersion[];
  activeVersion: number;
  busy: boolean;
  /** False on older APIs, which send no operations per version. */
  showOperations: boolean;
  /** False for a built-in: only a server upgrade activates its versions. */
  canActivate: boolean;
  onActivate: (version: number) => void;
}) {
  const columnDefs = useMemo<ColDef<ExtensionVersion>[]>(() => {
    const columns: ColDef<ExtensionVersion>[] = [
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
    ];
    if (showOperations) {
      columns.push({
        headerName: "Supported operations",
        valueGetter: (p) => formatOperations(p.data?.operations) ?? "—",
        minWidth: 250,
      });
    }
    if (!canActivate) return columns;
    columns.push({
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
    });
    return columns;
  }, [activeVersion, busy, showOperations, canActivate, onActivate]);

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

/**
 * Run log column header with an info button that opens the column explanation
 * in a popover, as on the Usage page. The button takes focus and opens on
 * click, tap, Enter or Space. AG Grid's own header tooltip opens on hover only
 * and has no background over the rows.
 */
function HelpHeader({ displayName, help }: { displayName: string; help: string }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  // AG Grid sorts on a click or a touch tap in the header cell, and its
  // listeners run before the React handlers. A tap also cancels the click.
  // Stop both at the button and toggle here.
  useEffect(() => {
    const button = trigger.current;
    if (!button) return;
    const toggle = (event: MouseEvent) => {
      event.stopPropagation();
      setOpen((value) => !value);
    };
    const keepTap = (event: TouchEvent) => event.stopPropagation();
    button.addEventListener("click", toggle);
    button.addEventListener("touchstart", keepTap, { passive: true });
    return () => {
      button.removeEventListener("click", toggle);
      button.removeEventListener("touchstart", keepTap);
    };
  }, []);
  return (
    <span className="flex min-w-0 items-center gap-1">
      <span className="ag-header-cell-text min-w-0 truncate">{displayName}</span>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          ref={trigger}
          type="button"
          aria-label={`About ${displayName}`}
          data-column-help=""
          className="hit-area inline-flex shrink-0 cursor-help items-center rounded-sm text-muted-foreground/70 outline-none hover:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
        >
          <Info aria-hidden className="size-3" />
        </PopoverTrigger>
        <PopoverContent
          side="bottom"
          align="start"
          collisionPadding={16}
          className="w-64 max-w-[calc(100vw-2rem)] p-3 text-xs"
        >
          {help}
        </PopoverContent>
      </Popover>
    </span>
  );
}

/**
 * Keys on a header help button open the explanation and do not sort. Tab on
 * the focused header cell moves to its help button.
 */
function helpHeaderKeys({ event }: SuppressHeaderKeyboardEventParams<ExtensionRun>): boolean {
  const target = event.target;
  if (target instanceof Element && target.closest("[data-column-help]")) {
    return event.key !== "Tab";
  }
  return event.key === "Tab" && !event.shiftKey;
}

/** Tail of the extension run log. Each row names the extension and the version that ran. */
function RunLogGrid({ runs, extensionName }: { runs: ExtensionRun[]; extensionName: string }) {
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
        headerName: "Executed as",
        colId: "executedAs",
        width: 200,
        suppressSizeToFit: true,
        valueGetter: (p) => (p.data ? `${extensionName} v${p.data.version}` : ""),
        cellClass: "font-mono text-xs",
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
          p.data ? (
            <Badge
              variant={
                p.data.action === "error" ||
                p.data.action === "timeout" ||
                p.data.action === "load-error"
                  ? "destructive"
                  : "outline"
              }
              size="tag"
            >
              {p.data.action}
            </Badge>
          ) : null,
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
        headerName: "Initiating agent",
        headerComponentParams: {
          innerHeaderComponent: HelpHeader,
          help: "The agent whose own request started this run. Empty when a person, an integration or the system started it.",
        },
        suppressHeaderKeyboardEvent: helpHeaderKeys,
        field: "agentId",
        width: 160,
        suppressSizeToFit: true,
        cellRenderer: (p: ICellRendererParams<ExtensionRun>) =>
          p.data?.agentId ? (
            <span title={p.data.agentId}>
              <AgentLink agentId={p.data.agentId} />
            </span>
          ) : (
            <span className="text-xs text-muted-foreground" title="No agent started this run">
              —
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
    [extensionName],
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

  if (!current) return <p className="text-sm text-muted-foreground">No files in this bundle.</p>;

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
        <pre className="max-h-[70dvh] overflow-auto rounded-md border bg-card p-3 font-mono text-xs whitespace-pre-wrap">
          {source}
        </pre>
      )}
    </div>
  );
}

/** What a declared schedule runs: one script, one workflow, or one task prompt. */
function scheduleTarget(schedule: ExtensionScheduleAsset): ReactNode {
  if (schedule.script) {
    return (
      <>
        runs script <span className="font-mono">{schedule.script}</span>
      </>
    );
  }
  if (schedule.workflow) {
    return (
      <>
        runs workflow <span className="font-mono">{schedule.workflow}</span>
      </>
    );
  }
  if (schedule.task) {
    return (
      <>
        starts a task from <span className="font-mono">{schedule.task}</span>
      </>
    );
  }
  return "no target";
}

/** Scripts, schedules, skills, workflows, and agent profiles the manifest declares. */
function ManifestAssets({ assets }: { assets: ExtensionManifest["assets"] }) {
  const hasHooks = Boolean(assets.hooks);
  const scripts = assets.scripts ?? [];
  const schedules = assets.schedules ?? [];
  const skills = assets.skills ?? [];
  const workflows = assets.workflows ?? [];
  const agentProfiles = assets.agentProfiles ?? [];
  if (
    scripts.length === 0 &&
    schedules.length === 0 &&
    skills.length === 0 &&
    workflows.length === 0 &&
    agentProfiles.length === 0
  ) {
    return (
      <p className="text-sm text-muted-foreground">
        {hasHooks
          ? "Hooks only. This bundle declares no scripts, schedules, skills, workflows, or agent profiles."
          : "This bundle declares no hooks and no assets."}
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-4">
      {scripts.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <h4 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Scripts
          </h4>
          <ul className="flex flex-col gap-1.5">
            {scripts.map((script) => (
              <li key={script.name} className="text-sm">
                <span className="font-mono">{script.name}</span>
                <span className="font-mono text-xs text-muted-foreground"> · {script.file}</span>
                <div className="text-xs text-muted-foreground">{script.description}</div>
              </li>
            ))}
          </ul>
        </div>
      )}
      {schedules.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <h4 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Schedules
          </h4>
          <ul className="flex flex-col gap-1.5">
            {schedules.map((schedule) => {
              const cadence = schedule.cronExpression
                ? describeCron(schedule.cronExpression)
                : schedule.intervalMs
                  ? `Every ${formatInterval(schedule.intervalMs)}`
                  : "No cadence";
              return (
                <li key={schedule.name} className="text-sm">
                  <span className="font-mono">{schedule.name}</span>
                  <span className="text-xs text-muted-foreground">
                    {" "}
                    · {scheduleTarget(schedule)} · {cadence}
                    {schedule.cronExpression && (
                      <code className="ml-1 font-mono">({schedule.cronExpression})</code>
                    )}
                    {schedule.timezone ? ` · ${schedule.timezone}` : ""}
                  </span>
                  {schedule.description && (
                    <div className="text-xs text-muted-foreground">{schedule.description}</div>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {(skills.length > 0 || workflows.length > 0) && (
        <div className="flex flex-col gap-1.5">
          <h4 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Skills &amp; workflows
          </h4>
          <div className="flex flex-wrap gap-1.5">
            {skills.map(({ dir }) => (
              <Badge
                key={`skill:${dir}`}
                variant="outline"
                size="tag"
                className="font-mono normal-case"
              >
                skill · {dir.split("/").pop()}
              </Badge>
            ))}
            {workflows.map(({ file }) => (
              <Badge
                key={`workflow:${file}`}
                variant="outline"
                size="tag"
                className="font-mono normal-case"
              >
                workflow · {file}
              </Badge>
            ))}
          </div>
        </div>
      )}
      {agentProfiles.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <h4 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Agent profiles
          </h4>
          <ul className="flex flex-col gap-1.5">
            {agentProfiles.map((profile) => (
              <li key={profile.name} className="text-sm">
                <span className="font-mono">{profile.name}</span>
                <span className="font-mono text-xs text-muted-foreground"> · {profile.dir}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

const ASSET_KIND_LABEL: Record<ExtensionManagedAsset["kind"], string> = {
  script: "Scripts",
  schedule: "Schedules",
  workflow: "Workflows",
  skill: "Skills",
  "agent-profile": "Agent profiles",
};

const ASSET_KIND_ORDER: ExtensionManagedAsset["kind"][] = [
  "script",
  "schedule",
  "workflow",
  "skill",
  "agent-profile",
];

/**
 * The name of an asset, linked to its page when the caller's role sees that
 * page. A hidden page shows the plain name.
 */
function AssetName({
  kind,
  id,
  name,
  className,
  testId,
}: {
  kind: ExtensionManagedAsset["kind"];
  id: string;
  name: string;
  className: string;
  testId?: string;
}) {
  const href = assetHref(kind, id);
  const canReadProfiles = useCanRequest("agent_profile.read");
  if (!useCanSeeHref()(href) || (kind === "agent-profile" && !canReadProfiles))
    return <span className={className}>{name}</span>;
  return (
    <Link
      to={href}
      data-testid={testId}
      data-kind={kind}
      data-asset-id={id}
      className={cn(className, "underline-offset-2 hover:underline")}
    >
      {name}
    </Link>
  );
}

/** The assets the extension manages now, each linked to its own page. */
function ActiveAssets({ assets }: { assets: ExtensionManagedAsset[] }) {
  if (assets.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">This extension manages no assets right now.</p>
    );
  }
  return (
    <div data-testid="extension-active-assets" className="flex flex-col gap-4">
      {ASSET_KIND_ORDER.map((kind) => {
        const ofKind = assets
          .filter((asset) => asset.kind === kind)
          .sort((a, b) => a.name.localeCompare(b.name));
        if (ofKind.length === 0) return null;
        const headingId = `extension-assets-${kind}`;
        return (
          <div key={kind} className="flex flex-col gap-1.5">
            <h4
              id={headingId}
              className="text-xs font-medium uppercase tracking-wide text-muted-foreground"
            >
              {ASSET_KIND_LABEL[kind]}
            </h4>
            <ul aria-labelledby={headingId} className="flex flex-col gap-1.5">
              {ofKind.map((asset) => (
                <li key={asset.id} className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
                  <AssetName
                    kind={asset.kind}
                    id={asset.id}
                    name={asset.name}
                    className="min-w-0 break-all font-mono"
                    testId="extension-asset-link"
                  />
                  {asset.scope ? (
                    <Badge
                      variant="outline"
                      size="tag"
                      title={asset.scopeId ? `Scope ID ${asset.scopeId}` : undefined}
                    >
                      {asset.scope}
                    </Badge>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        );
      })}
    </div>
  );
}

/** Who installed the extension: an agent, a known person, or nothing on record. */
function Installer({
  agentId,
  userId,
}: {
  agentId: string | null;
  userId: string | null | undefined;
}) {
  const lookupUser = useUserLookup();
  if (agentId) return <AgentLink agentId={agentId} />;
  if (userId) return <UserChip userRef={userId} user={lookupUser(userId)} />;
  return <span className="text-muted-foreground">Not recorded</span>;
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
  const canWrite = useCan("extension.write");
  const canActivate = useCan("extension.activate");
  const patch = usePatchExtension(extensionId);
  const enable = useEnableExtension(extensionId);
  const disable = useDisableExtension(extensionId);
  const activate = useActivateExtensionVersion(extensionId);
  const remove = useDeleteExtension(extensionId);

  // Stop fetching once a delete starts: its success drops these caches, and a
  // still-enabled observer would re-create them and poll the 404.
  const live = active && !remove.isPending && !remove.isSuccess;
  const { data: bundle, isLoading, error } = useExtension(extensionId, { enabled: live });
  const { data: versions } = useExtensionVersions(extensionId, { enabled: live });
  const { data: runs } = useExtensionRuns(extensionId, { enabled: live });
  const { data: typeDefsText } = useExtensionTypeDefs();
  const { supported: ownershipSupported } = useFeatureGate(MANAGED_ASSETS_MIN_VERSION);

  const [priority, setPriority] = useState("0");
  const [configText, setConfigText] = useState("{}");
  const [configDirty, setConfigDirty] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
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
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Spinner className="size-3.5" /> Loading extension…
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
  const hasHooks = Boolean(manifest.assets.hooks);
  // The server refuses to uninstall a built-in or to activate one of its
  // versions, and keeps a required built-in enabled.
  const builtin = extension.source === "builtin";
  const required = extension.required === true;
  const activeAssets = ownershipSupported ? bundle.assets : undefined;
  const dependentCopies = ownershipSupported ? (bundle.dependentCopies ?? []) : [];
  const activeOperations = formatOperations(bundle.activeOperations);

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

  const busy =
    patch.isPending ||
    enable.isPending ||
    disable.isPending ||
    activate.isPending ||
    remove.isPending;

  // Delete/Enable move into the sheet header (no row of their own)
  const actions = (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {!builtin && canWrite && (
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
      )}
      {!canActivate || (required && extension.enabled) ? null : extension.enabled ? (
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
    <div id={`extension-content-${extensionId}`} tabIndex={-1} className="flex flex-col gap-6">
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

      {builtin && <ExtensionReplacements extensionId={extensionId} active={live} />}

      {/* Tighter Bundle card on a phone (less chrome above the source) */}
      <Card className="max-sm:gap-4 max-sm:py-4">
        <CardHeader className="max-sm:px-4">
          <CardTitle>Bundle</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-4 max-sm:px-4">
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
            <InfoRow label="Manifest version">
              <span className="font-mono text-xs">{manifest.version}</span>
            </InfoRow>
            <InfoRow label="Runtime">
              <span className="font-mono text-xs">{manifest.runtime}</span>
            </InfoRow>
            <InfoRow label="Hooks">
              {manifest.assets.hooks ? (
                <span className="font-mono text-xs break-all">{manifest.assets.hooks}</span>
              ) : (
                <span className="text-xs text-muted-foreground">None</span>
              )}
            </InfoRow>
            <InfoRow label="Installer">
              <Installer agentId={extension.createdByAgentId} userId={extension.createdBy} />
            </InfoRow>
            {activeOperations !== null && (
              <InfoRow label="Supported operations">
                <span className="text-xs">{activeOperations}</span>
              </InfoRow>
            )}
            <InfoRow label="Execution identity">
              <span className="text-xs">
                {extension.name} v{extension.activeVersion}
              </span>
            </InfoRow>
            <InfoRow label="Author">{manifest.author || "—"}</InfoRow>
          </div>
          {/* Description clamped to 2 lines with "Show more" */}
          <InfoRow label="Description">
            {manifest.description ? (
              <CollapsibleDescription
                text={manifest.description}
                collapsedClassName="line-clamp-2"
              />
            ) : (
              "—"
            )}
          </InfoRow>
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
          {builtin ? (
            <p className="text-xs text-muted-foreground">
              Read-only. This extension ships with the server, and a server upgrade updates it.
              {required ? " The swarm needs it, so it stays enabled." : null}
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">
              Read-only. Bundles install from the{" "}
              <Link to="/settings/extensions/new" className="underline underline-offset-2">
                extension catalog
              </Link>
              ; reinstall from there to pick up a newer version.
            </p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Assets</CardTitle>
        </CardHeader>
        <CardContent>
          {activeAssets ? (
            <ActiveAssets assets={activeAssets} />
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
              readOnly={!canWrite}
              type="number"
              value={priority}
              onChange={(e) => setPriority(e.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center gap-1.5">
              <Label htmlFor="ext-config">Config (JSON)</Label>
              <InfoTip content="Stored values are scrubbed on read, so secrets show as placeholders. The server validates the config against the extension schema on enable." />
            </div>
            <Textarea
              id="ext-config"
              readOnly={!canWrite}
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
              {canWrite ? "Saving replaces the whole object." : "These settings are read-only."}
            </p>
          </div>
          {canWrite && (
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
          )}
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
            busy={busy}
            showOperations={(versions ?? []).some((version) => version.operations !== undefined)}
            canActivate={!builtin && canActivate}
            onActivate={(version) => {
              loadedKey.current = null;
              activate.mutate(version, {
                onError: (err) => setSaveError(err.message),
              });
            }}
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
              {hasHooks
                ? "No runs yet. Entries appear when the extension handles an event or runs a script."
                : "No runs yet. Entries appear when a schedule or workflow of the extension runs a script."}
            </p>
          ) : (
            <RunLogGrid runs={runs ?? []} extensionName={extension.name} />
          )}
        </CardContent>
      </Card>

      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {extension.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              Removes the extension and the assets it manages. Replaced assets and forks stay. You
              can reinstall it from the catalog.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {dependentCopies.length > 0 ? (
            <div className="flex flex-col gap-2 text-sm">
              <p id="extension-dependent-copies-note">
                {dependentCopies.length === 1
                  ? "This copy uses an asset of this extension. It pauses until you choose a new target:"
                  : `These ${dependentCopies.length} copies use assets of this extension. They pause until you choose a new target:`}
              </p>
              <ul
                data-testid="extension-dependent-copies"
                aria-labelledby="extension-dependent-copies-note"
                className="flex max-h-48 flex-col gap-1 overflow-y-auto rounded-md border p-2"
              >
                {dependentCopies.map((copy) => (
                  <li key={`${copy.kind}:${copy.id}`} className="flex min-w-0 items-center gap-2">
                    <Badge variant="outline" size="tag">
                      {copy.kind}
                    </Badge>
                    <AssetName
                      kind={copy.kind}
                      id={copy.id}
                      name={copy.name}
                      className="min-w-0 break-all font-mono"
                    />
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirmDelete(false);
                handleDelete();
              }}
            >
              Delete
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
  onClose: () => void;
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
    <Sheet open={open} onOpenChange={(next) => !next && onClose()}>
      <SheetContent className="w-full gap-0 p-0 sm:max-w-3xl" {...focus.contentProps}>
        <SheetHeader className="border-b border-border px-4 py-3 pr-12 sm:px-6 sm:py-4 sm:pr-12">
          <SheetTitle className="flex min-w-0 items-center gap-2">
            <span className="truncate font-mono">{extension?.name ?? "Extension"}</span>
            {extension && (
              <Badge variant={statusBadgeVariant(extension.status)} size="tag">
                {extension.status}
              </Badge>
            )}
            {extension && <BuiltinBadges extension={extension} />}
          </SheetTitle>
          {/* Actions share the description row, so the name keeps the full title line */}
          <div className="flex min-w-0 items-center gap-2">
            <SheetDescription className="min-w-0 flex-1">
              {extension
                ? `Active v${extension.activeVersion} of ${extension.version} · ${extension.consecutiveFailures} consecutive failures`
                : "Installed extension"}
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
                onClose();
              }}
            />
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
