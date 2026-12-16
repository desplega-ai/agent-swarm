import type { ColDef, RowClickedEvent } from "ag-grid-community";
import { AlertCircle } from "lucide-react";
import { useCallback, useMemo } from "react";
import { useAgentProfiles } from "@/api/hooks/use-agent-profiles";
import type { AgentProfileSummary } from "@/api/types";
import {
  AgentProfileAvailability,
  agentProfilesErrorMessage,
} from "@/components/shared/agent-profile-preview";
import { DataGrid } from "@/components/shared/data-grid";
import { ManagedByBadge } from "@/components/shared/managed-by-badge";
import { MobileList, MobileListRow } from "@/components/shared/mobile-list";
import { AlertCallout } from "@/components/ui/alert-callout";
import { useIsMobile } from "@/hooks/use-mobile";
import { isRowNavigationSuppressed } from "@/lib/grid-row-click";
import { matchesSearchTerms } from "@/lib/list-search";
import { ProfileDetailSheet } from "./profile-detail-sheet";

const EMPTY_MESSAGE = "No agent profiles. Install an extension that ships one.";

function profileSearchText(profile: AgentProfileSummary) {
  return [profile.name, profile.description, profile.managedBy?.extensionName]
    .filter(Boolean)
    .join(" ");
}

/**
 * Reusable worker profiles, separate from live workers. `profileId` (the
 * `profile` URL param) opens the detail sheet, so
 * `/agents?view=profiles&profile=<id>` is a deep link.
 */
export function ProfilesView({
  search,
  profileId,
  onOpenProfile,
}: {
  search: string;
  profileId: string | null;
  onOpenProfile: (id: string | null) => void;
}) {
  const { data: profiles, isLoading, error } = useAgentProfiles();
  const isMobile = useIsMobile();

  const searched = useMemo(() => {
    const rows = [...(profiles ?? [])].sort((a, b) => a.name.localeCompare(b.name));
    if (!search.trim()) return rows;
    return rows.filter((profile) => matchesSearchTerms(profileSearchText(profile), search));
  }, [profiles, search]);

  const columnDefs = useMemo<ColDef<AgentProfileSummary>[]>(
    () => [
      {
        field: "name",
        headerName: "Name",
        width: 300,
        minWidth: 200,
        cellRenderer: (params: { data: AgentProfileSummary | undefined }) => {
          const profile = params.data;
          if (!profile) return null;
          return (
            <span className="flex min-w-0 items-center gap-2">
              <span className="max-w-full shrink-0 truncate font-mono font-semibold">
                {profile.name}
              </span>
              <ManagedByBadge managedBy={profile.managedBy} />
            </span>
          );
        },
      },
      {
        field: "revision",
        headerName: "Revision",
        width: 110,
        cellRenderer: (params: { value: number }) => (
          <span className="font-mono tabular-nums">{params.value}</span>
        ),
      },
      {
        field: "available",
        headerName: "Availability",
        width: 130,
        valueGetter: (params) => (params.data?.available ? "Available" : "Unavailable"),
        cellRenderer: (params: { data: AgentProfileSummary | undefined }) =>
          params.data ? <AgentProfileAvailability available={params.data.available} /> : null,
      },
      {
        field: "hasSetupScript",
        headerName: "Setup script",
        width: 130,
        valueGetter: (params) => (params.data?.hasSetupScript ? "Yes" : "No"),
      },
      {
        field: "description",
        headerName: "Description",
        flex: 1,
        minWidth: 200,
      },
    ],
    [],
  );

  const onRowClicked = useCallback(
    (event: RowClickedEvent<AgentProfileSummary>) => {
      // AG Grid sees the native click before React's stopPropagation, so a
      // click on the extension badge link must not also open the profile.
      if (isRowNavigationSuppressed(event.event?.target)) return;
      if (event.data) onOpenProfile(event.data.id);
    },
    [onOpenProfile],
  );

  if (error && !profiles) {
    return (
      <>
        <AlertCallout tone="error" icon={AlertCircle}>
          {agentProfilesErrorMessage(error)}
        </AlertCallout>
        <ProfileDetailSheet profileId={profileId} onClose={() => onOpenProfile(null)} />
      </>
    );
  }

  return (
    <>
      {isMobile ? (
        <MobileList label="Agent profiles" loading={isLoading} emptyMessage={EMPTY_MESSAGE}>
          {searched.map((profile) => (
            <MobileListRow
              key={profile.id}
              onClick={() => onOpenProfile(profile.id)}
              selected={profile.id === profileId}
              title={<span className="font-mono">{profile.name}</span>}
              status={<AgentProfileAvailability available={profile.available} />}
              meta={[
                profile.managedBy ? `From ${profile.managedBy.extensionName}` : "Independent",
                `Revision ${profile.revision}`,
                profile.hasSetupScript ? "Setup script" : null,
              ]}
            />
          ))}
        </MobileList>
      ) : (
        <DataGrid
          rowData={searched}
          columnDefs={columnDefs}
          onRowClicked={onRowClicked}
          loading={isLoading}
          emptyMessage={EMPTY_MESSAGE}
          paginationQueryKey="agentProfiles"
          getRowId={(params) => params.data.id}
        />
      )}
      <ProfileDetailSheet profileId={profileId} onClose={() => onOpenProfile(null)} />
    </>
  );
}
