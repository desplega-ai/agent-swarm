import { useQueryClient } from "@tanstack/react-query";
import { AlertCircle, ExternalLink, RefreshCw } from "lucide-react";
import { useEffect, useRef } from "react";
import { Link } from "react-router-dom";
import {
  AGENT_PROFILE_KEY,
  AGENT_PROFILES_KEY,
  useAgentProfile,
  useAgentProfiles,
} from "@/api/hooks/use-agent-profiles";
import {
  AgentProfilePreview,
  agentProfilesErrorMessage,
} from "@/components/shared/agent-profile-preview";
import { ManagedByBadge } from "@/components/shared/managed-by-badge";
import { AlertCallout } from "@/components/ui/alert-callout";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { SettingsRow } from "@/components/ui/settings-row";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { useCanSeeHref } from "@/lib/command-palette/routes-context";
import { useCan } from "@/lib/use-can";

export interface ProfilePickerStatus {
  /** Why Create is blocked, or null when the accepted revision is ready. */
  blocker: string | null;
  /** The profile's max tasks, for the blank-field helper. */
  defaultMaxTasks: number | null;
}

/**
 * Pick an installed profile for a new pool worker. The first preview of a
 * pick is the selection. When a refetch brings another revision, the preview
 * reloads and Create stays blocked until the user selects the new revision.
 * Setup stays off unless the user opts in for this revision.
 */
export function PoolAgentProfilePicker({
  profileId,
  onProfileIdChange,
  acceptedRevision,
  onAcceptRevision,
  includeSetupScript,
  onIncludeSetupScriptChange,
  onStatusChange,
}: {
  profileId: string;
  onProfileIdChange: (id: string) => void;
  acceptedRevision: number | null;
  /** Select a revision. The caller also turns setup off. */
  onAcceptRevision: (revision: number) => void;
  includeSetupScript: boolean;
  onIncludeSetupScriptChange: (include: boolean) => void;
  onStatusChange: (status: ProfilePickerStatus) => void;
}) {
  const queryClient = useQueryClient();
  const canApproveSetup = useCan("agent.setup-script.write");
  const canSeeHref = useCanSeeHref();
  const { data: profiles, isLoading: listLoading, error: listError } = useAgentProfiles();
  const {
    data: preview,
    isLoading: previewLoading,
    error: previewError,
  } = useAgentProfile(profileId || undefined);
  const summary = profiles?.find((profile) => profile.id === profileId);
  const shown = preview && preview.id === profileId ? preview : undefined;
  const profilesHref = shown ? `/agents?view=profiles&profile=${encodeURIComponent(shown.id)}` : "";

  // The list and the preview disagree: reload both once, so the preview shows
  // the newest revision before anyone selects it.
  const reloaded = useRef<string | null>(null);
  useEffect(() => {
    if (!summary || !shown || summary.revision === shown.revision) return;
    const pair = `${profileId}:${summary.revision}:${shown.revision}`;
    if (reloaded.current === pair) return;
    reloaded.current = pair;
    void queryClient.invalidateQueries({ queryKey: AGENT_PROFILES_KEY });
    void queryClient.invalidateQueries({ queryKey: [...AGENT_PROFILE_KEY, profileId] });
  }, [profileId, queryClient, shown, summary]);

  // The first preview of a new pick is what the user selected.
  useEffect(() => {
    if (shown && acceptedRevision === null) onAcceptRevision(shown.revision);
  }, [acceptedRevision, onAcceptRevision, shown]);

  const stale = !!shown && acceptedRevision !== null && shown.revision !== acceptedRevision;
  const blocker = !profileId
    ? "Pick a profile."
    : previewError
      ? "The profile preview failed to load."
      : !shown || acceptedRevision === null
        ? "Loading the profile preview."
        : stale
          ? "Select the new profile revision first."
          : !shown.available
            ? "This profile is unavailable."
            : null;
  const defaultMaxTasks = shown?.agentDefaults.maxTasks ?? null;
  useEffect(() => {
    onStatusChange({ blocker, defaultMaxTasks });
  }, [blocker, defaultMaxTasks, onStatusChange]);

  return (
    <div className="space-y-4">
      <SettingsRow
        label="Profile"
        htmlFor="pool-agent-profile"
        required
        helper="The worker copies this revision once. Later profile changes do not reach it."
      >
        <Select value={profileId} onValueChange={onProfileIdChange}>
          <SelectTrigger id="pool-agent-profile" className="w-full">
            <SelectValue placeholder={listLoading ? "Loading profiles…" : "Pick a profile"} />
          </SelectTrigger>
          <SelectContent>
            {(profiles ?? []).map((profile) => (
              <SelectItem key={profile.id} value={profile.id} disabled={!profile.available}>
                <span className="font-mono">{profile.name}</span>
                {profile.available ? null : (
                  <span className="text-muted-foreground">(unavailable)</span>
                )}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingsRow>

      {listError ? (
        <AlertCallout tone="error" icon={AlertCircle}>
          {agentProfilesErrorMessage(listError)}
        </AlertCallout>
      ) : profiles && profiles.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No profiles yet. Install an extension that ships one.
        </p>
      ) : null}

      {profileId ? (
        previewError ? (
          <AlertCallout tone="error" icon={AlertCircle}>
            {agentProfilesErrorMessage(previewError)}
          </AlertCallout>
        ) : !shown || previewLoading ? (
          <Skeleton className="h-40 rounded-md" />
        ) : (
          <section
            aria-label="Profile preview"
            className="space-y-4 rounded-md border border-border p-3"
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 truncate font-mono text-sm font-medium">{shown.name}</span>
              <ManagedByBadge managedBy={shown.managedBy} newTab />
              <span className="font-mono text-xs tabular-nums text-muted-foreground">
                Revision {shown.revision}
              </span>
              {canSeeHref(profilesHref) ? (
                <Button type="button" size="xs" variant="ghost" className="ml-auto" asChild>
                  <Link to={profilesHref} target="_blank" rel="noopener noreferrer">
                    <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                    Open in Profiles
                  </Link>
                </Button>
              ) : null}
            </div>
            {stale ? (
              <AlertCallout
                tone="warning"
                icon={AlertCircle}
                title="This profile changed"
                action={
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => onAcceptRevision(shown.revision)}
                  >
                    <RefreshCw className="h-4 w-4" aria-hidden />
                    Use revision {shown.revision}
                  </Button>
                }
              >
                You selected revision {acceptedRevision}. Review revision {shown.revision} below,
                then select it.
              </AlertCallout>
            ) : null}
            {shown.available ? null : (
              <AlertCallout tone="warning" icon={AlertCircle}>
                This profile is unavailable. Pick another profile.
              </AlertCallout>
            )}
            <AgentProfilePreview
              profile={shown}
              setupNote={
                <SettingsRow
                  label="Include setup script"
                  htmlFor="pool-agent-include-setup"
                  helper={
                    canApproveSetup
                      ? "Off by default. When on, the worker runs this script when it boots."
                      : "Your role cannot approve setup scripts. The worker starts without it."
                  }
                >
                  <Switch
                    id="pool-agent-include-setup"
                    checked={includeSetupScript}
                    onCheckedChange={onIncludeSetupScriptChange}
                    disabled={!canApproveSetup || stale}
                  />
                </SettingsRow>
              }
            />
          </section>
        )
      ) : null}
    </div>
  );
}
