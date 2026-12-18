import { useQuery } from "@tanstack/react-query";
import { FileX, FolderOpen, HardDrive, Unplug } from "lucide-react";
import { type ReactNode, useMemo } from "react";
import { Link, Navigate, useLocation, useParams } from "react-router-dom";
import { useAgentFsAccess } from "@/api/hooks/use-agent-fs";
import { CombAccountMenu } from "@/components/comb/account-menu";
import { CombBreadcrumbs } from "@/components/comb/breadcrumbs";
import { CombLayoutProvider, useCombLayout } from "@/components/comb/comb-layout";
import { ConnectCard } from "@/components/comb/connect-card";
import { DriveCommentsButton } from "@/components/comb/drive-comments-modal";
import { OpenInAgentFsButton } from "@/components/comb/file-actions";
import { FileActions, FileSubtitle, FileTitle } from "@/components/comb/file-header";
import { FileDialogsProvider } from "@/components/comb/file-menu";
import { FileView } from "@/components/comb/file-view";
import { FolderView } from "@/components/comb/folder-view";
import { CombPresenceProvider } from "@/components/comb/presence-context";
import { CombSearchButton } from "@/components/comb/search-dialog";
import { FullWidthButton, LeftPanel, LeftPanelSheet } from "@/components/comb/side-panels";
import { EmptyState } from "@/components/shared/empty-state";
import { PageSkeleton } from "@/components/shared/page-skeleton";
import { Button } from "@/components/ui/button";
import { useAgentFs } from "@/contexts/agent-fs-context";
import { useConfig } from "@/hooks/use-config";
import { useMediaQuery } from "@/hooks/use-media-query";
import {
  fileRedirectPath,
  misroutedFileCandidates,
  misroutedLinkDecision,
  misroutedLinkQuery,
} from "@/lib/agent-fs/state";
import { type CombLocation, combPath, parseCombSplat } from "@/lib/comb/paths";
import { useCanSee } from "@/lib/use-can";
import { cn } from "@/lib/utils";

/** Comb: the swarm's agent-fs drive, read with the human's own agent-fs key. */
export default function CombPage() {
  const agentFs = useAgentFs();
  const { orgId: routeOrgId } = useParams();
  const { search } = useLocation();
  // A role without the Configuration page would bounce off its link.
  const canConfigure = useCanSee("configuration");

  const redirect = fileRedirectPath(routeOrgId, agentFs);
  // Keep the query of a deep link.
  if (redirect) return <Navigate to={`${redirect}${search}`} replace />;

  switch (agentFs.state) {
    case "loading":
      return <PageSkeleton />;
    case "disabled":
      return (
        <EmptyState
          icon={FolderOpen}
          title="Files is off"
          description="Files shows the swarm's agent-fs drive here. It turns on by itself once agent-fs is set up (AGENT_FS_API_URL). COMB_ENABLED=false in Settings, Configuration turns it off."
          action={
            <>
              {canConfigure ? (
                <Button asChild size="sm">
                  <Link to="/settings/configuration?search=COMB_ENABLED">Open Configuration</Link>
                </Button>
              ) : null}
              <RouteOpenInAgentFs />
            </>
          }
          fullPage
        />
      );
    case "unreachable":
      return (
        <EmptyState
          icon={Unplug}
          title="Cannot reach agent-fs"
          description={
            agentFs.error && agentFs.error.status !== 0
              ? agentFs.error.message
              : `No answer from ${agentFs.endpoint}. Check AGENT_FS_PUBLIC_URL in Settings, Configuration.`
          }
          action={
            <>
              <Button size="sm" onClick={agentFs.retry}>
                Retry
              </Button>
              <RouteOpenInAgentFs />
            </>
          }
          fullPage
        />
      );
    case "needs-connect":
    case "invalid-key":
      return (
        <div className="flex flex-1 flex-col items-center justify-start gap-3 pt-16 pb-8">
          <ConnectCard />
          <RouteOpenInAgentFs />
        </div>
      );
    case "ready":
      return <ConnectedView />;
  }
}

/**
 * step-13: Slack and prompt links point at Comb. Without a key, with Comb off
 * (a rollback), or with agent-fs unreachable, the file or folder in the route
 * still opens in the agent-fs live UI.
 */
function RouteOpenInAgentFs() {
  const { orgId, driveId, "*": splat } = useParams();
  if (!orgId || !driveId) return null;
  return <OpenInAgentFsButton target={parseCombSplat({ orgId, driveId, splat })} labeled />;
}

function ConnectedView() {
  const { orgId, driveId, "*": splat } = useParams();
  const { search, hash } = useLocation();
  const agentFs = useAgentFs();
  const { apiUrl } = useConfig().config;
  const location = useMemo(
    () => (orgId && driveId ? parseCombSplat({ orgId, driveId, splat }) : null),
    [orgId, driveId, splat],
  );
  // A link outside the swarm drive (guessed ids) opens the file it means on it.
  const candidates = useMemo(
    () =>
      orgId && driveId
        ? misroutedFileCandidates(
            { orgId, driveId, splat },
            { orgId: agentFs.orgId, driveId: agentFs.driveId },
          )
        : null,
    [orgId, driveId, splat, agentFs.orgId, agentFs.driveId],
  );
  const access = useAgentFsAccess();
  const probe = misroutedLinkQuery(access, location, candidates);
  const misrouted = useQuery(probe);
  const decision = misroutedLinkDecision(probe.enabled === true, misrouted);

  if (decision === "wait") return <PageSkeleton />;
  if (decision === "missing" && candidates?.[0]) {
    // A UI state, not an HTTP 404: the SPA answers every `/file` route with 200.
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-3">
        <CombHeader title={null} />
        <EmptyState
          icon={FileX}
          title="File not found"
          description={`${candidates[0].path} is not in the swarm drive. It may have moved or been deleted.`}
          action={
            <Button asChild size="sm">
              <Link to={combPath({ ...candidates[0], path: "/" })}>Open Files</Link>
            </Button>
          }
          fullPage
        />
      </div>
    );
  }
  // The canonical URL replaces the guessed one (no extra history entry).
  if (typeof decision === "object") {
    return <Navigate to={`${decision.to}${search}${hash}`} replace />;
  }
  // "stay": the original link opens, or shows its own error.

  if (!location) {
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-3">
        <CombHeader title={null} />
        <EmptyState
          icon={HardDrive}
          title="No swarm drive yet"
          description="The swarm has not set up its agent-fs drive. Check AGENT_FS_DEFAULT_ORG_ID and AGENT_FS_DEFAULT_DRIVE_ID in Settings, Configuration."
          fullPage
        />
      </div>
    );
  }
  return (
    // Panel state is per swarm: a new API URL starts from its own stored state.
    <CombLayoutProvider key={apiUrl} location={location}>
      {/* One presence connection per drive (other people's avatars and cursors). */}
      <CombPresenceProvider
        key={`${location.orgId}/${location.driveId}`}
        orgId={location.orgId}
        driveId={location.driveId}
      >
        <FileDialogsProvider current={location.path}>
          <CombWorkspace location={location} />
        </FileDialogsProvider>
      </CombPresenceProvider>
    </CombLayoutProvider>
  );
}

/**
 * One header row (the title, the file actions, the account), then the left
 * panel (Files and Outline), the content, and for a file the comment panel.
 */
function CombWorkspace({ location }: { location: CombLocation }) {
  const layout = useCombLayout();
  const inline = layout?.inline ?? true;
  const file = location.isFolder ? null : location;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <CombHeader
        lead={inline ? null : <LeftPanelSheet location={location} />}
        title={file ? <FileTitle file={file} /> : <CombBreadcrumbs location={location} />}
        subtitle={file ? <FileSubtitle file={file} /> : null}
        actions={file ? <FileActions file={file} /> : null}
        search={
          <>
            <DriveCommentsButton location={location} />
            <FullWidthButton />
            <CombSearchButton drive={location} />
          </>
        }
      />
      <div className="flex min-h-0 flex-1 gap-3">
        {inline ? <LeftPanel location={location} /> : null}
        <section aria-label="Drive content" className="flex min-h-0 min-w-0 flex-1 flex-col">
          {file ? (
            <FileView key={`${file.orgId}/${file.driveId}:${file.path}`} file={file} />
          ) : (
            // Keyed per folder: a new folder starts with its own filter (`?filter=`).
            <FolderView
              key={`${location.orgId}/${location.driveId}:${location.path}`}
              folder={location}
            />
          )}
        </section>
      </div>
    </div>
  );
}

/**
 * The Comb header: the title with its subtitle, the actions, and the account.
 * One height for files and folders, so the panels below never move. On phones
 * the actions move to the subtitle row, so the name keeps the width. Search
 * stays next to the account on every width.
 */
function CombHeader({
  lead,
  title,
  subtitle,
  actions,
  search,
}: {
  lead?: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  search?: ReactNode;
}) {
  const wide = useMediaQuery("(min-width: 640px)");
  const actionGroup = actions ? (
    <div className="flex shrink-0 items-center gap-0.5">{actions}</div>
  ) : null;
  return (
    <div className="flex min-h-11 shrink-0 items-center gap-2">
      {lead}
      <div className="flex min-w-0 flex-1 flex-col">
        {title}
        {subtitle || (!wide && actionGroup) ? (
          <div className="flex min-w-0 items-center justify-between gap-2">
            {subtitle}
            {wide ? null : actionGroup}
          </div>
        ) : null}
      </div>
      {wide ? actionGroup : null}
      <div className={cn("flex shrink-0 items-center gap-0.5", wide && actionGroup && "ml-2")}>
        {search}
        <CombAccountMenu />
      </div>
    </div>
  );
}
