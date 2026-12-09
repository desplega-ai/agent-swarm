import type { ColDef } from "ag-grid-community";
import {
  AlertCircle,
  CheckCircle2,
  GitMerge,
  Inbox,
  Loader2,
  Search,
  Send,
  Trash2,
  UserPlus,
  Users,
  X,
} from "lucide-react";
import { useDeferredValue, useEffect, useMemo, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { useInvitesSupport } from "@/api/hooks/use-invites-support";
import { useDeleteUser, useUnmapped, useUserMergeJob, useUsers } from "@/api/hooks/use-users";
import type { User } from "@/api/types";
import { DataGridColumnsMenu } from "@/components/shared/columns-menu";
import {
  DataGrid,
  type DataGridColumnsState,
  HIDE_WHEN_COMPACT,
  useDataGridColumns,
} from "@/components/shared/data-grid";
import { MobileList, MobileListRow } from "@/components/shared/mobile-list";
import { UserAvatar } from "@/components/shared/user-avatar";
import { AlertCallout } from "@/components/ui/alert-callout";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PageHeader } from "@/components/ui/page-header";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useCurrentUser } from "@/contexts/current-user-context";
import { useIsMobile } from "@/hooks/use-mobile";
import { useRolesGate } from "@/hooks/use-roles-gate";
import { readStringParam, useUrlSearchState } from "@/hooks/use-url-search-state";
import { isRowNavigationSuppressed } from "@/lib/grid-row-click";
import { formatRelative } from "@/lib/relative-time";
import { useGrantsState, useIsAdmin } from "@/lib/use-can";
import { userTitle } from "@/lib/user-title";
import { DeletePersonDialog } from "./delete-person-dialog";
import { IdentityBadgeList } from "./identity-badges";
import { InviteDialog } from "./invite-dialog";
import { MergeModal } from "./merge-modal";
import { NewUserDialog } from "./new-user-dialog";
import { UnmappedTab } from "./unmapped/unmapped-tab";
import { BudgetBadge, UserStatusPill } from "./user-status";

/**
 * Tokenized substring match — every whitespace-separated query token must
 * appear (case-insensitive) somewhere in the haystack. Cheap, no fuzzy deps.
 */
function tokenMatch(haystack: string, query: string): boolean {
  const tokens = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  const hay = haystack.toLowerCase();
  return tokens.every((t) => hay.includes(t));
}

function buildHaystack(u: User): string {
  return [
    u.name,
    u.email ?? "",
    userTitle(u) ?? "",
    ...(u.roles ?? []),
    ...(u.emailAliases ?? []),
    ...(u.identities ?? []).flatMap((i) => [i.kind, i.externalId]),
  ].join(" ");
}

function RoleChips({ roles }: { roles: string[] }) {
  return (
    <span className="inline-flex max-w-full min-w-0 items-center gap-1 align-middle">
      {roles.map((role) => (
        <Badge key={role} variant="outline" size="tag" className="min-w-0 shrink" title={role}>
          <span className="truncate">{role}</span>
        </Badge>
      ))}
    </span>
  );
}

const ACCESS_COLUMN: ColDef<User> = {
  colId: "roles",
  headerName: "Access",
  flex: 1,
  minWidth: 180,
  // A string value: a poll that changes nothing does not repaint the cell.
  valueGetter: (params) => params.data?.roles?.join(", "),
  cellRenderer: (params: { data: User | undefined }) => (
    <RoleChips roles={params.data?.roles ?? []} />
  ),
};

function PeopleTable({
  users,
  isLoading,
  showRoles,
  canDelete,
  selfUserId,
  onDelete,
  onRowClick,
  columns,
}: {
  users: User[] | undefined;
  isLoading: boolean;
  /** The API sends each person's RBAC role names. */
  showRoles: boolean;
  canDelete: boolean;
  selfUserId: string | null;
  onDelete: (user: User) => void;
  onRowClick: (id: string) => void;
  columns: DataGridColumnsState;
}) {
  const isMobile = useIsMobile();
  const columnDefs = useMemo<ColDef<User>[]>(
    () => [
      {
        field: "name",
        headerName: "Name",
        flex: 1,
        minWidth: 200,
        cellRenderer: (params: { value: string; data: User | undefined }) => {
          if (!params.data) return null;
          return (
            <div className="flex items-center gap-2">
              <UserAvatar
                id={params.data.id}
                name={params.data.name}
                avatar={params.data.avatar ?? null}
              />
              <div className="flex flex-col py-1 leading-tight">
                <span className="text-sm font-medium">{params.value}</span>
                {params.data.email && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <span className="text-[11px] text-muted-foreground">{params.data.email}</span>
                    </TooltipTrigger>
                    {params.data.emailAliases && params.data.emailAliases.length > 0 && (
                      <TooltipContent>
                        <div className="text-xs font-medium mb-1">Aliases</div>
                        <ul className="space-y-0.5 font-mono text-[11px]">
                          {params.data.emailAliases.map((a) => (
                            <li key={a}>{a}</li>
                          ))}
                        </ul>
                      </TooltipContent>
                    )}
                  </Tooltip>
                )}
              </div>
            </div>
          );
        },
      },
      {
        // The id stays "role", so saved column layouts keep this column.
        colId: "role",
        headerName: "Title",
        context: HIDE_WHEN_COMPACT,
        width: 160,
        valueGetter: (params) => (params.data ? userTitle(params.data) : undefined),
        cellRenderer: (params: { data: User | undefined }) => {
          if (!params.data) return null;
          const role = userTitle(params.data)?.trim();
          if (!role) return <span className="text-muted-foreground/60">—</span>;
          return <span className="text-sm">{role}</span>;
        },
      },
      ...(showRoles ? [ACCESS_COLUMN] : []),
      {
        field: "identities",
        headerName: "Identities",
        context: HIDE_WHEN_COMPACT,
        flex: 1.4,
        minWidth: 220,
        cellRenderer: (params: { data: User | undefined }) => {
          if (!params.data) return null;
          return <IdentityBadgeList identities={params.data.identities} maxVisible={2} />;
        },
      },
      {
        field: "dailyBudgetUsd",
        headerName: "Budget",
        context: HIDE_WHEN_COMPACT,
        width: 140,
        cellRenderer: (params: { data: User | undefined }) => {
          if (!params.data) return null;
          return (
            <Tooltip>
              <TooltipTrigger asChild>
                <span>
                  <BudgetBadge value={params.data.dailyBudgetUsd} />
                </span>
              </TooltipTrigger>
              <TooltipContent>Enforced at task claim time for MCP-created tasks.</TooltipContent>
            </Tooltip>
          );
        },
      },
      {
        field: "status",
        headerName: "Status",
        width: 130,
        cellRenderer: (params: { data: User | undefined }) => {
          if (!params.data) return null;
          return <UserStatusPill status={params.data.status} />;
        },
      },
      {
        field: "lastUpdatedAt",
        headerName: "Last update",
        context: HIDE_WHEN_COMPACT,
        width: 140,
        cellRenderer: (params: { value: string }) => (
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="text-xs text-muted-foreground">{formatRelative(params.value)}</span>
            </TooltipTrigger>
            <TooltipContent className="font-mono text-[10px]">{params.value}</TooltipContent>
          </Tooltip>
        ),
      },
      ...(canDelete
        ? [
            {
              colId: "actions",
              headerName: "",
              width: 56,
              minWidth: 56,
              maxWidth: 56,
              sortable: false,
              resizable: false,
              suppressHeaderMenuButton: true,
              cellRenderer: (params: { data: User | undefined }) => {
                const target = params.data;
                if (!target) return null;
                const isSelf = selfUserId !== null && target.id === selfUserId;
                return (
                  <div
                    className="flex h-full items-center justify-end"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="size-7 text-muted-foreground hover:text-status-error hover:bg-status-error/10"
                            disabled={isSelf}
                            aria-label={`Delete ${target.name}`}
                            onClick={() => onDelete(target)}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </span>
                      </TooltipTrigger>
                      <TooltipContent>
                        {isSelf ? "You cannot delete your own account" : `Delete ${target.name}`}
                      </TooltipContent>
                    </Tooltip>
                  </div>
                );
              },
            } satisfies ColDef<User>,
          ]
        : []),
    ],
    [showRoles, canDelete, selfUserId, onDelete],
  );

  // The grid clips every column but the first two at phone width; rows keep
  // the role and the identity count in view.
  if (isMobile) {
    return (
      <MobileList
        label="People"
        loading={isLoading}
        emptyMessage="No users yet. Add the first one with the New user button."
        className="min-h-0 flex-1 overflow-y-auto"
      >
        {(users ?? []).map((user) => (
          <MobileListRow
            key={user.id}
            to={`/people/${user.id}`}
            title={user.name}
            titleLines={1}
            leading={<UserAvatar id={user.id} name={user.name} avatar={user.avatar ?? null} />}
            status={<UserStatusPill status={user.status} />}
            meta={[
              user.email,
              userTitle(user) || null,
              showRoles && user.roles?.length ? <RoleChips key="roles" roles={user.roles} /> : null,
              user.identities?.length
                ? `${user.identities.length} identit${user.identities.length === 1 ? "y" : "ies"}`
                : null,
            ]}
          />
        ))}
      </MobileList>
    );
  }

  return (
    <DataGrid
      rowData={users}
      columnDefs={columnDefs}
      columns={columns}
      loading={isLoading}
      emptyMessage="No users yet — invite the first one with the New user button."
      paginationQueryKey="people"
      onRowClicked={(e) => {
        const target = e.event?.target;
        if (
          isRowNavigationSuppressed(target) ||
          (target instanceof Element && target.closest('[col-id="actions"]') != null)
        ) {
          return;
        }
        if (e.data) onRowClick(e.data.id);
      }}
    />
  );
}

export default function PeoplePage() {
  const gridColumns = useDataGridColumns("people");
  const navigate = useNavigate();
  const location = useLocation();
  const { searchParams, setParam } = useUrlSearchState();

  // Tabs are URL-driven so deep-linking works (/people, /people/unmapped).
  const tab =
    readStringParam(searchParams, "tab") === "unmapped" || location.pathname.includes("/unmapped")
      ? "unmapped"
      : "people";

  const isMobile = useIsMobile();
  const { data: users, isLoading } = useUsers();
  const showRoles = useRolesGate().supported;
  const { data: unmapped } = useUnmapped();
  const unmappedCount = unmapped?.length ?? 0;

  // Search is URL-backed and scoped to the People tab. Unmapped owns its own params.
  const query = readStringParam(searchParams, "q");
  const deferredQuery = useDeferredValue(query);

  const activeUsers = useMemo(() => users?.filter((u) => !u.deletingAt), [users]);

  const filteredUsers = useMemo(() => {
    if (!activeUsers) return undefined;
    const q = deferredQuery.trim();
    if (!q) return activeUsers;
    return activeUsers.filter((u) => tokenMatch(buildHaystack(u), q));
  }, [activeUsers, deferredQuery]);

  const [newUserOpen, setNewUserOpen] = useState(false);
  const [mergeOpen, setMergeOpen] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<User | null>(null);
  const routeDeleteJob =
    (location.state as { deleteJob?: { id: string; name: string } } | null)?.deleteJob ?? null;
  const [trackedDeleteJob, setTrackedDeleteJob] = useState<{ id: string; name: string } | null>(
    routeDeleteJob,
  );
  useEffect(() => {
    if (routeDeleteJob) setTrackedDeleteJob(routeDeleteJob);
  }, [routeDeleteJob]);
  const deleteJobQuery = useUserMergeJob(trackedDeleteJob?.id ?? null);
  const retryDelete = useDeleteUser();
  const deleteJob = deleteJobQuery.data ?? null;
  // Invites assign a role: admins only, on an API that serves them.
  const isAdmin = useIsAdmin();
  const { operatorTab } = useGrantsState();
  const { userId: ownId } = useCurrentUser();
  const canDelete = isAdmin && (operatorTab || ownId !== null);
  const selfUserId = operatorTab ? null : ownId;
  const invitesSupported = useInvitesSupport();
  const canInvite = isAdmin && invitesSupported;

  return (
    <div className="flex flex-col flex-1 min-h-0 gap-4">
      <PageHeader title="People" />

      <Tabs
        value={tab}
        onValueChange={(v) => {
          const next = v === "unmapped" ? "unmapped" : "people";
          const nextParams = new URLSearchParams(searchParams);
          if (next === "people") nextParams.delete("tab");
          else nextParams.set("tab", next);
          void navigate(
            {
              pathname: next === "unmapped" ? "/people/unmapped" : "/people",
              search: nextParams.toString(),
            },
            { replace: true },
          );
        }}
        className="flex flex-col flex-1 min-h-0"
      >
        {/* Toolbar: People-tab search on the LEFT, tabs pinned to the FAR
            RIGHT via `ml-auto`. Search only renders while the People tab is
            active — the Unmapped tab owns its own search input. `ml-auto` on
            the tabs container guarantees right-alignment regardless of
            whether the search input is present or what width it takes. */}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 shrink-0 md:flex-nowrap">
          {tab === "people" && (
            <div className="relative min-w-0 flex-1 basis-full max-md:order-last md:max-w-md md:basis-40">
              <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
              <Input
                value={query}
                onChange={(e) => setParam("q", e.target.value, { reset: ["peoplePage"] })}
                placeholder="Search people, emails, aliases, identities…"
                className="pl-8 h-9"
              />
              {query && (
                <div className="absolute right-2 top-1/2 -translate-y-1/2 text-[10px] text-muted-foreground">
                  {filteredUsers?.length ?? 0} / {activeUsers?.length ?? 0}
                </div>
              )}
            </div>
          )}

          <TabsList className="shrink-0 max-md:min-w-0 max-md:flex-1 md:ml-auto">
            <TabsTrigger value="people" className="max-md:flex-1">
              <Users className="mr-1.5 h-3.5 w-3.5 max-md:hidden" />
              People ({activeUsers?.length ?? 0})
            </TabsTrigger>
            <TabsTrigger value="unmapped" className="max-md:flex-1">
              <Inbox className="mr-1.5 h-3.5 w-3.5 max-md:hidden" />
              Unmapped
              {unmappedCount > 0 && (
                <Badge
                  variant="outline"
                  size="tag"
                  className="ml-1.5 border-status-warning/30 bg-status-warning/10 text-status-warning-strong"
                >
                  {unmappedCount}
                </Badge>
              )}
            </TabsTrigger>
          </TabsList>
          {tab === "people" && !isMobile ? <DataGridColumnsMenu state={gridColumns} /> : null}
          {/* Page actions ride the toolbar, right of the tabs — no lone
              header action row. */}
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="outline"
                size="icon"
                className="size-8 shrink-0"
                onClick={() => setMergeOpen(true)}
                aria-label="Merge users"
              >
                <GitMerge className="h-4 w-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Merge users</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                size="icon"
                className="size-8 shrink-0"
                onClick={() => setNewUserOpen(true)}
                aria-label="New user"
              >
                <UserPlus className="h-4 w-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>New user</TooltipContent>
          </Tooltip>
          {canInvite ? (
            <Button
              variant="outline"
              size="sm"
              className="h-8 shrink-0"
              onClick={() => setInviteOpen(true)}
            >
              <Send />
              <span className="max-md:sr-only">Invite</span>
            </Button>
          ) : null}
        </div>

        <TabsContent value="people" className="flex-1 min-h-0 flex flex-col gap-3">
          {trackedDeleteJob ? (
            <AlertCallout
              tone={
                deleteJob?.status === "failed"
                  ? "error"
                  : deleteJob?.status === "done"
                    ? "success"
                    : "info"
              }
              icon={
                deleteJob?.status === "failed"
                  ? AlertCircle
                  : deleteJob?.status === "done"
                    ? CheckCircle2
                    : Loader2
              }
              className="items-center"
            >
              <div className="flex flex-1 flex-wrap items-center justify-between gap-2 text-xs">
                <span>
                  {deleteJob?.status === "failed"
                    ? `Background cleanup failed for ${trackedDeleteJob.name} (job ${trackedDeleteJob.id.slice(0, 8)}): ${deleteJob.error ?? "unknown error"}`
                    : deleteJob?.status === "done"
                      ? `Background cleanup finished for ${trackedDeleteJob.name} (job ${trackedDeleteJob.id.slice(0, 8)}).`
                      : `Cleaning up ${trackedDeleteJob.name} in the background (job ${trackedDeleteJob.id.slice(0, 8)}${deleteJob?.phase ? `, ${deleteJob.phase}` : ""})…`}
                </span>
                <div className="flex items-center gap-1.5">
                  {deleteJob?.status === "failed" ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-6 px-2 text-xs"
                      disabled={retryDelete.isPending}
                      onClick={() => {
                        retryDelete.mutate(deleteJob.sourceUserId, {
                          onSuccess: (nextJob) => {
                            setTrackedDeleteJob({
                              id: nextJob.id,
                              name: trackedDeleteJob.name,
                            });
                            toast.success(`Re-queued cleanup for ${trackedDeleteJob.name}`);
                          },
                          onError: (err) => {
                            toast.error(
                              err instanceof Error ? err.message : "Failed to retry cleanup",
                            );
                          },
                        });
                      }}
                    >
                      {retryDelete.isPending ? "Retrying…" : "Retry"}
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-6"
                    aria-label="Dismiss cleanup status"
                    onClick={() => setTrackedDeleteJob(null)}
                  >
                    <X className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
            </AlertCallout>
          ) : null}
          <PeopleTable
            users={filteredUsers}
            isLoading={isLoading}
            showRoles={showRoles}
            canDelete={canDelete}
            selfUserId={selfUserId}
            onDelete={setDeleteTarget}
            columns={gridColumns}
            onRowClick={(id) => navigate(`/people/${id}`)}
          />
        </TabsContent>

        <TabsContent value="unmapped" className="flex-1 min-h-0 flex flex-col">
          <UnmappedTab />
        </TabsContent>
      </Tabs>

      <NewUserDialog open={newUserOpen} onOpenChange={setNewUserOpen} />
      {canInvite ? <InviteDialog open={inviteOpen} onOpenChange={setInviteOpen} /> : null}
      <MergeModal open={mergeOpen} onOpenChange={setMergeOpen} />
      <DeletePersonDialog
        user={deleteTarget}
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        onDeleted={(job) => {
          if (deleteTarget) {
            setTrackedDeleteJob({ id: job.id, name: deleteTarget.name });
          }
        }}
      />
    </div>
  );
}
