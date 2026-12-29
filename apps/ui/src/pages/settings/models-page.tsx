import type { ColDef, ICellRendererParams } from "ag-grid-community";
import { AlertCircle, Layers, Plus, RotateCcw, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { ModelsApiError } from "@/api/client";
import {
  useDeleteModelProfile,
  useModelProfiles,
  useUpdateModelProfile,
} from "@/api/hooks/use-model-profiles";
import {
  useDeleteModelGroup,
  useSaveModelGroup,
  useSwarmModelGroups,
} from "@/api/hooks/use-swarm-model-groups";
import type { ModelProfile, SwarmModelGroup } from "@/api/types";
import { DataGrid } from "@/components/shared/data-grid";
import { EmptyState } from "@/components/shared/empty-state";
import { HarnessIcon } from "@/components/shared/harness-icon";
import { MobileList, MobileListRow } from "@/components/shared/mobile-list";
import { PageSkeleton } from "@/components/shared/page-skeleton";
import { REASONING_EFFORT_LABEL } from "@/components/shared/reasoning-effort-icon";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { AlertCallout } from "@/components/ui/alert-callout";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useIsMobile } from "@/hooks/use-mobile";
import { HARNESS_LABEL } from "@/lib/agent-runtime-models";
import {
  canResetGroupSeed,
  canResetProfileSeed,
  groupSeedBadge,
  isTierSeed,
  profileSeedBadge,
  type SeedBadge,
  type SeedBadgeTone,
} from "@/lib/model-seed-badge";
import { GroupDialog } from "./models/group-dialog";
import { ProfileDialog } from "./models/profile-dialog";

const ALL_HARNESSES = "__all__";

const SEED_TONE_CLASS: Record<Exclude<SeedBadgeTone, "success">, string> = {
  info: "border-status-info/30 text-status-info-strong",
  warning: "border-status-warning/30 text-status-warning-strong",
  neutral: "text-status-neutral-strong",
};

/** Only a row that differs from the shipped default gets a badge. */
function SeedStatus({ badge }: { badge: SeedBadge | null }) {
  if (!badge) return null;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {badge.tone === "success" ? (
          <span className="text-xs text-muted-foreground">{badge.label}</span>
        ) : (
          <Badge variant="outline" size="tag" className={SEED_TONE_CLASS[badge.tone]}>
            {badge.label}
          </Badge>
        )}
      </TooltipTrigger>
      <TooltipContent>{badge.hint}</TooltipContent>
    </Tooltip>
  );
}

function effortText(profile: ModelProfile): string {
  return profile.effort ? REASONING_EFFORT_LABEL[profile.effort] : "Auto";
}

function NameCell({
  name,
  subtitle,
  harness,
}: {
  name: string;
  subtitle: string | null;
  harness?: string | null;
}) {
  return (
    <div className="leading-tight py-1 min-w-0">
      <div className="font-mono text-sm font-medium truncate">{name}</div>
      {subtitle ? (
        <div className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground min-w-0">
          {harness ? <HarnessIcon harness={harness} className="size-3.5 shrink-0" /> : null}
          <span className="truncate">{subtitle}</span>
        </div>
      ) : null}
    </div>
  );
}

function ProfilesTab({
  harness,
  editing,
  onEditingChange,
  readOnly,
  onForbidden,
}: {
  harness: string;
  editing: ModelProfile | null | undefined;
  onEditingChange: (value: ModelProfile | null | undefined) => void;
  readOnly: boolean;
  onForbidden: () => void;
}) {
  const isMobile = useIsMobile();
  const profiles = useModelProfiles();
  const update = useUpdateModelProfile();
  const remove = useDeleteModelProfile();
  // Targets outlive `open`, so a title keeps its name while the dialog closes.
  const [resetting, setResetting] = useState<ModelProfile | null>(null);
  const [resetOpen, setResetOpen] = useState(false);
  const [deleting, setDeleting] = useState<ModelProfile | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const all = profiles.data ?? [];
  const rows = harness === ALL_HARNESSES ? all : all.filter((p) => p.harness === harness);

  function openReset(row: ModelProfile) {
    setResetting(row);
    setResetOpen(true);
  }

  function openDelete(row: ModelProfile) {
    setDeleting(row);
    setDeleteError(null);
    setDeleteOpen(true);
  }

  // A 403 closes every write dialog, so no enabled write button outlives the
  // read-only switch and the read-only notice is what the operator sees.
  function lockReadOnly() {
    onEditingChange(undefined);
    setResetOpen(false);
    setDeleteOpen(false);
    onForbidden();
  }

  /** True (and the tab locked) on a 403. */
  function forbidden(err: Error): boolean {
    if (!(err instanceof ModelsApiError) || err.status !== 403) return false;
    lockReadOnly();
    return true;
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: the openers only call state setters.
  const columnDefs = useMemo<ColDef<ModelProfile>[]>(
    () => [
      {
        // The harness sits under the name, so the grid fits beside the settings rail.
        headerName: "Name",
        field: "name",
        flex: 1.4,
        minWidth: 190,
        tooltipValueGetter: (p) => p.data?.description ?? null,
        cellRenderer: (p: ICellRendererParams<ModelProfile>) =>
          p.data ? (
            <NameCell
              name={p.data.name}
              subtitle={HARNESS_LABEL[p.data.harness] ?? p.data.harness}
              harness={p.data.harness}
            />
          ) : null,
      },
      {
        headerName: "Model",
        field: "model",
        flex: 1,
        minWidth: 120,
        cellClass: "font-mono text-xs",
        tooltipField: "model",
      },
      {
        headerName: "Effort",
        colId: "effort",
        width: 84,
        suppressSizeToFit: true,
        valueGetter: (p) => (p.data ? effortText(p.data) : ""),
      },
      {
        headerName: "Fallbacks",
        colId: "fallbacks",
        flex: 1,
        minWidth: 100,
        // One line, first tried first; the tooltip holds the whole list.
        cellClass: "font-mono text-xs",
        valueGetter: (p) => p.data?.fallbacks?.join(" › ") ?? "",
        tooltipValueGetter: (p) => p.data?.fallbacks?.join(" › ") || null,
      },
      {
        headerName: "Status",
        colId: "seed",
        width: 145,
        suppressSizeToFit: true,
        cellRenderer: (p: ICellRendererParams<ModelProfile>) =>
          p.data ? <SeedStatus badge={profileSeedBadge(p.data)} /> : null,
      },
      {
        headerName: "",
        colId: "actions",
        width: 84,
        suppressSizeToFit: true,
        sortable: false,
        hide: readOnly,
        cellRenderer: (p: ICellRendererParams<ModelProfile>) => {
          const row = p.data;
          if (!row) return null;
          return (
            <span className="flex h-full w-full items-center justify-end gap-1.5">
              {canResetProfileSeed(row) ? (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      size="icon"
                      variant="outline"
                      className="h-7 w-7"
                      aria-label={`Reset ${row.name} to default`}
                      onClick={(event) => {
                        event.stopPropagation();
                        openReset(row);
                      }}
                    >
                      <RotateCcw className="h-4 w-4" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>Reset to default</TooltipContent>
                </Tooltip>
              ) : null}
              {isTierSeed(row) ? null : (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      size="icon"
                      variant="destructive-outline"
                      className="h-7 w-7"
                      aria-label={`Delete ${row.name}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        openDelete(row);
                      }}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>Delete</TooltipContent>
                </Tooltip>
              )}
            </span>
          );
        },
      },
    ],
    [readOnly],
  );

  /** The grid's row actions, as 44px tap targets beside a phone row. */
  function phoneControls(row: ModelProfile) {
    const controls = [
      canResetProfileSeed(row) ? (
        <Button
          key="reset"
          type="button"
          size="icon"
          variant="ghost"
          className="h-9 w-9 text-muted-foreground"
          aria-label={`Reset ${row.name} to default`}
          onClick={() => openReset(row)}
        >
          <RotateCcw className="h-4 w-4" />
        </Button>
      ) : null,
      isTierSeed(row) ? null : (
        <Button
          key="delete"
          type="button"
          size="icon"
          variant="ghost"
          className="h-9 w-9 text-muted-foreground"
          aria-label={`Delete ${row.name}`}
          onClick={() => openDelete(row)}
        >
          <Trash2 className="h-4 w-4" />
        </Button>
      ),
    ];
    // An empty slot on a row without actions keeps every row's chevron in one column.
    return controls.some(Boolean) ? controls : [<span key="slot" aria-hidden />];
  }

  if (profiles.isLoading) return <PageSkeleton />;

  const defaults = resetting?.seed?.defaults;

  return (
    <div className="flex flex-col flex-1 min-h-0 gap-4">
      {readOnly ? (
        <AlertCallout tone="info" icon={AlertCircle} className="shrink-0">
          Read only: writing model profiles needs the operator API key.
        </AlertCallout>
      ) : null}

      {profiles.error ? (
        <Alert variant="destructive">
          <AlertDescription>
            Failed to load model profiles: {profiles.error.message}
          </AlertDescription>
        </Alert>
      ) : all.length === 0 ? (
        <EmptyState
          icon={Layers}
          title="No model profiles"
          description="Tasks and agents pick a profile to choose what they run on."
        />
      ) : isMobile ? (
        <MobileList label="Model profiles" emptyMessage="No profiles" className="flex-none">
          {rows.map((profile) => {
            const badge = profileSeedBadge(profile);
            return (
              <MobileListRow
                key={profile.id}
                onClick={readOnly ? undefined : () => onEditingChange(profile)}
                title={profile.name}
                titleLines={1}
                status={badge ? <SeedStatus badge={badge} /> : undefined}
                meta={[
                  <span key="harness" className="inline-flex items-center gap-1">
                    <HarnessIcon harness={profile.harness} className="size-3 shrink-0" />
                    <span>{HARNESS_LABEL[profile.harness] ?? profile.harness}</span>
                  </span>,
                  profile.model,
                  effortText(profile),
                ]}
                controls={readOnly ? undefined : phoneControls(profile)}
              />
            );
          })}
        </MobileList>
      ) : (
        <DataGrid
          rowData={rows}
          columnDefs={columnDefs}
          pagination={false}
          emptyMessage="No profiles on this harness."
          rowHeight={56}
          getRowId={(p) => p.data.id}
          onRowClicked={(event) => {
            // AG Grid sees the native click before React's stopPropagation.
            const target = event.event?.target as HTMLElement | null;
            if (readOnly || target?.closest("button")) return;
            if (event.data) onEditingChange(event.data);
          }}
        />
      )}

      {editing !== undefined ? (
        <ProfileDialog
          key={editing?.id ?? "new"}
          profile={editing}
          profiles={all}
          onOpenChange={(open) => {
            if (!open) onEditingChange(undefined);
          }}
          onForbidden={lockReadOnly}
        />
      ) : null}

      <AlertDialog open={resetOpen} onOpenChange={setResetOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Reset {resetting?.name} to its default?</AlertDialogTitle>
            <AlertDialogDescription>
              Sets the model to {defaults?.model} and the effort to Auto, and restores the default
              description. Clears its fallbacks and credential allowlist. After that, it follows new
              default models.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <Button
              type="button"
              disabled={update.isPending}
              onClick={() => {
                const target = resetting;
                const input = target?.seed?.defaults;
                if (!target || !input) return;
                update.mutate(
                  { name: target.name, input },
                  {
                    onSuccess: () => {
                      toast.success(`Reset ${target.name}`);
                      setResetOpen(false);
                    },
                    onError: (err) => {
                      forbidden(err);
                      toast.error(err.message);
                    },
                  },
                );
              }}
            >
              {update.isPending ? "Resetting…" : "Reset"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {deleting?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              A profile that an agent, an open task, a schedule, a fallback list or a model group
              still names cannot be deleted.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {deleteError ? (
            <AlertCallout tone="error" icon={AlertCircle}>
              {deleteError}
            </AlertCallout>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <Button
              type="button"
              variant="destructive"
              disabled={remove.isPending}
              onClick={() => {
                const target = deleting;
                if (!target) return;
                setDeleteError(null);
                remove.mutate(target.name, {
                  onSuccess: () => {
                    toast.success(`Deleted ${target.name}`);
                    setDeleteOpen(false);
                  },
                  // The 409 names what still holds the profile; keep the dialog open to show it.
                  onError: (err) => {
                    if (forbidden(err)) toast.error(err.message);
                    else setDeleteError(err.message);
                  },
                });
              }}
            >
              {remove.isPending ? "Deleting…" : "Delete"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function GroupsTab({
  editing,
  onEditingChange,
  readOnly,
  onForbidden,
}: {
  editing: SwarmModelGroup | null | undefined;
  onEditingChange: (value: SwarmModelGroup | null | undefined) => void;
  readOnly: boolean;
  onForbidden: () => void;
}) {
  const isMobile = useIsMobile();
  const groups = useSwarmModelGroups();
  const profiles = useModelProfiles();
  const save = useSaveModelGroup();
  const remove = useDeleteModelGroup();
  // Targets outlive `open`, so a title keeps its name while the dialog closes.
  const [resetting, setResetting] = useState<SwarmModelGroup | null>(null);
  const [resetOpen, setResetOpen] = useState(false);
  const [deleting, setDeleting] = useState<SwarmModelGroup | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  function openReset(row: SwarmModelGroup) {
    setResetting(row);
    setResetOpen(true);
  }

  function openDelete(row: SwarmModelGroup) {
    setDeleting(row);
    setDeleteError(null);
    setDeleteOpen(true);
  }

  // Same latch as the Profiles tab: a 403 closes every write dialog.
  function lockReadOnly() {
    onEditingChange(undefined);
    setResetOpen(false);
    setDeleteOpen(false);
    onForbidden();
  }

  /** True (and the tab locked) on a 403. */
  function forbidden(err: Error): boolean {
    if (!(err instanceof ModelsApiError) || err.status !== 403) return false;
    lockReadOnly();
    return true;
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: the openers only call state setters.
  const columnDefs = useMemo<ColDef<SwarmModelGroup>[]>(
    () => [
      {
        headerName: "Name",
        field: "name",
        flex: 1,
        minWidth: 170,
        cellRenderer: (p: ICellRendererParams<SwarmModelGroup>) =>
          p.data ? <NameCell name={p.data.name} subtitle={p.data.description} /> : null,
      },
      {
        headerName: "Members",
        colId: "members",
        flex: 2,
        // The four columns' floor (644px) must fit the grid beside the settings rail: a wider
        // floor scrolled the grid and clipped the actions column at the right edge.
        minWidth: 200,
        // One line, first preferred; the tooltip holds the whole list.
        cellClass: "font-mono text-xs",
        valueGetter: (p) => p.data?.members.join(" › ") ?? "",
        tooltipValueGetter: (p) => p.data?.members.join(" › ") ?? null,
      },
      {
        headerName: "Status",
        colId: "seed",
        width: 190,
        suppressSizeToFit: true,
        cellRenderer: (p: ICellRendererParams<SwarmModelGroup>) =>
          p.data ? <SeedStatus badge={groupSeedBadge(p.data)} /> : null,
      },
      {
        headerName: "",
        colId: "actions",
        width: 84,
        suppressSizeToFit: true,
        sortable: false,
        hide: readOnly,
        cellRenderer: (p: ICellRendererParams<SwarmModelGroup>) => {
          const row = p.data;
          if (!row) return null;
          return (
            <span className="flex h-full w-full items-center justify-end gap-1.5">
              {canResetGroupSeed(row) ? (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      size="icon"
                      variant="outline"
                      className="h-7 w-7"
                      aria-label={`Reset ${row.name} to default`}
                      onClick={(event) => {
                        event.stopPropagation();
                        openReset(row);
                      }}
                    >
                      <RotateCcw className="h-4 w-4" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>Reset to default</TooltipContent>
                </Tooltip>
              ) : null}
              {isTierSeed(row) ? null : (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      size="icon"
                      variant="destructive-outline"
                      className="h-7 w-7"
                      aria-label={`Delete ${row.name}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        openDelete(row);
                      }}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>Delete</TooltipContent>
                </Tooltip>
              )}
            </span>
          );
        },
      },
    ],
    [readOnly],
  );

  /** The grid's row actions, as 44px tap targets beside a phone row. */
  function phoneControls(row: SwarmModelGroup) {
    const controls = [
      canResetGroupSeed(row) ? (
        <Button
          key="reset"
          type="button"
          size="icon"
          variant="ghost"
          className="h-9 w-9 text-muted-foreground"
          aria-label={`Reset ${row.name} to default`}
          onClick={() => openReset(row)}
        >
          <RotateCcw className="h-4 w-4" />
        </Button>
      ) : null,
      isTierSeed(row) ? null : (
        <Button
          key="delete"
          type="button"
          size="icon"
          variant="ghost"
          className="h-9 w-9 text-muted-foreground"
          aria-label={`Delete ${row.name}`}
          onClick={() => openDelete(row)}
        >
          <Trash2 className="h-4 w-4" />
        </Button>
      ),
    ];
    // An empty slot on a row without actions keeps every row's chevron in one column.
    return controls.some(Boolean) ? controls : [<span key="slot" aria-hidden />];
  }

  if (groups.isLoading) return <PageSkeleton />;
  const rows = groups.data ?? [];
  const defaults = resetting?.seed?.defaults;

  return (
    <div className="flex flex-col flex-1 min-h-0 gap-4">
      {readOnly ? (
        <AlertCallout tone="info" icon={AlertCircle} className="shrink-0">
          Read only: writing model groups needs an admin.
        </AlertCallout>
      ) : null}

      {groups.error ? (
        <Alert variant="destructive">
          <AlertDescription>Failed to load model groups: {groups.error.message}</AlertDescription>
        </Alert>
      ) : rows.length === 0 ? (
        <EmptyState
          icon={Layers}
          title="No model groups"
          description="A task on a group runs the first profile its agent supports."
        />
      ) : isMobile ? (
        <MobileList label="Model groups" emptyMessage="No groups" className="flex-none">
          {rows.map((group) => {
            const badge = groupSeedBadge(group);
            return (
              <MobileListRow
                key={group.id}
                onClick={readOnly ? undefined : () => onEditingChange(group)}
                title={group.name}
                titleLines={1}
                status={badge ? <SeedStatus badge={badge} /> : undefined}
                meta={group.members}
                controls={readOnly ? undefined : phoneControls(group)}
              />
            );
          })}
        </MobileList>
      ) : (
        <DataGrid
          rowData={rows}
          columnDefs={columnDefs}
          pagination={false}
          emptyMessage="No groups."
          rowHeight={56}
          getRowId={(p) => p.data.id}
          onRowClicked={(event) => {
            // AG Grid sees the native click before React's stopPropagation.
            const target = event.event?.target as HTMLElement | null;
            if (readOnly || target?.closest("button")) return;
            if (event.data) onEditingChange(event.data);
          }}
        />
      )}

      {editing !== undefined ? (
        <GroupDialog
          key={editing?.id ?? "new"}
          group={editing}
          profiles={profiles.data ?? []}
          onOpenChange={(open) => {
            if (!open) onEditingChange(undefined);
          }}
          onForbidden={lockReadOnly}
        />
      ) : null}

      <AlertDialog open={resetOpen} onOpenChange={setResetOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Reset {resetting?.name} to its default?</AlertDialogTitle>
            <AlertDialogDescription>
              Sets the members back to {defaults?.members.join(" › ")} and restores the default
              description.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <Button
              type="button"
              disabled={save.isPending}
              onClick={() => {
                const target = resetting;
                const input = target?.seed?.defaults;
                if (!target || !input) return;
                save.mutate(
                  { create: false, name: target.name, ...input },
                  {
                    onSuccess: () => {
                      toast.success(`Reset ${target.name}`);
                      setResetOpen(false);
                    },
                    onError: (err) => {
                      forbidden(err);
                      toast.error(err.message);
                    },
                  },
                );
              }}
            >
              {save.isPending ? "Resetting…" : "Reset"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {deleting?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              A group that a schedule or an open task still names cannot be deleted.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {deleteError ? (
            <AlertCallout tone="error" icon={AlertCircle}>
              {deleteError}
            </AlertCallout>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <Button
              type="button"
              variant="destructive"
              disabled={remove.isPending}
              onClick={() => {
                const target = deleting;
                if (!target) return;
                setDeleteError(null);
                remove.mutate(target.name, {
                  onSuccess: () => {
                    toast.success(`Deleted ${target.name}`);
                    setDeleteOpen(false);
                  },
                  // The 409 names what still holds the group; keep the dialog open to show it.
                  onError: (err) => {
                    if (forbidden(err)) toast.error(err.message);
                    else setDeleteError(err.message);
                  },
                });
              }}
            >
              {remove.isPending ? "Deleting…" : "Delete"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/** Settings > Models: model profiles (`/api/model-profiles`) and groups (`/api/model-groups`). */
export default function ModelsPage() {
  const isMobile = useIsMobile();
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = searchParams.get("tab") === "groups" ? "groups" : "profiles";
  const profiles = useModelProfiles();
  const harnesses = useMemo(
    () => [...new Set((profiles.data ?? []).map((profile) => profile.harness))],
    [profiles.data],
  );
  const harness = searchParams.get("harness") ?? ALL_HARNESSES;
  // `undefined` = closed, `null` = create, a row = edit.
  const [editingProfile, setEditingProfile] = useState<ModelProfile | null | undefined>(undefined);
  const [editingGroup, setEditingGroup] = useState<SwarmModelGroup | null | undefined>(undefined);
  // A 403 on a write turns that tab read-only. Separate latches: profile writes need the
  // operator key, group writes an admin, so an admin user's tab can lock on profiles only.
  const [readOnly, setReadOnly] = useState(false);
  const [groupsReadOnly, setGroupsReadOnly] = useState(false);

  function setParam(key: string, value: string | null) {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value) next.set(key, value);
        else next.delete(key);
        return next;
      },
      { replace: true },
    );
  }

  return (
    <div className={isMobile ? "flex flex-col gap-4" : "flex flex-col flex-1 min-h-0 gap-4"}>
      <PageHeader
        className="shrink-0"
        title="Models"
        description="A profile sets a harness, a model and an effort. A group lists profiles in order of preference."
      />
      <Tabs
        value={tab}
        onValueChange={(value) => setParam("tab", value === "profiles" ? null : value)}
        className={isMobile ? "flex flex-col gap-4" : "flex flex-col flex-1 min-h-0 gap-4"}
      >
        <div className="sticky top-0 z-10 flex flex-wrap items-center gap-3 bg-background py-1 -my-1 shrink-0">
          <TabsList className="shrink-0">
            <TabsTrigger value="profiles">Profiles</TabsTrigger>
            <TabsTrigger value="groups">Groups</TabsTrigger>
          </TabsList>
          {tab === "profiles" ? (
            <Select
              value={harness}
              onValueChange={(value) => setParam("harness", value === ALL_HARNESSES ? null : value)}
            >
              <SelectTrigger className="w-48" aria-label="Harness">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL_HARNESSES}>All harnesses</SelectItem>
                {harnesses.map((option) => (
                  <SelectItem key={option} value={option}>
                    <HarnessIcon harness={option} className="size-3.5" />
                    <span>{HARNESS_LABEL[option] ?? option}</span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : null}
          {tab === "profiles" && !readOnly ? (
            <Button
              type="button"
              size="sm"
              className="ml-auto h-9"
              onClick={() => setEditingProfile(null)}
            >
              <Plus className="h-4 w-4" />
              New profile
            </Button>
          ) : null}
          {tab === "groups" && !groupsReadOnly ? (
            <Button
              type="button"
              size="sm"
              className="ml-auto h-9"
              onClick={() => setEditingGroup(null)}
            >
              <Plus className="h-4 w-4" />
              New group
            </Button>
          ) : null}
        </div>
        <TabsContent value="profiles" className="flex flex-col flex-1 min-h-0 mt-0">
          <ProfilesTab
            harness={harness}
            editing={editingProfile}
            onEditingChange={setEditingProfile}
            readOnly={readOnly}
            onForbidden={() => setReadOnly(true)}
          />
        </TabsContent>
        <TabsContent value="groups" className="flex flex-col flex-1 min-h-0 mt-0">
          <GroupsTab
            editing={editingGroup}
            onEditingChange={setEditingGroup}
            readOnly={groupsReadOnly}
            onForbidden={() => setGroupsReadOnly(true)}
          />
        </TabsContent>
      </Tabs>
    </div>
  );
}
