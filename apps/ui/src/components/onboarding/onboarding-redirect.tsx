import { useEffect, useState } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { isOnboardingOpen, useOnboarding } from "@/api/hooks/use-onboarding";
import { useConfig } from "@/hooks/use-config";
import { useCanPrompt } from "@/lib/use-can";

// API URLs whose `/setup` was opened during this page load. The redirect is a
// landing rule: once the operator has seen setup for a connection, in-app
// links out of it (a step's Settings link, step 7 opening the new session)
// must not bounce back to it. The header pill and the home card lead back
// instead. Keyed per connection, so another swarm with open onboarding still
// redirects.
const setupVisited = new Set<string>();

export function markSetupVisited(apiUrl: string) {
  setupVisited.add(apiUrl);
}

/** `/setup` was opened for this connection during this page load. */
export function wasSetupVisited(apiUrl: string): boolean {
  return setupVisited.has(apiUrl);
}

// Links from `/setup` open other dashboard pages in a new tab. A new tab is a
// new page load, so it carries this marker instead of the in-memory flag.
const FROM_SETUP_PARAM = "fromSetup";

/** Href for a link out of `/setup`: the landing tab must not bounce back. */
export function setupExitHref(path: string): string {
  return `${path}${path.includes("?") ? "&" : "?"}${FROM_SETUP_PARAM}=1`;
}

/**
 * Mounted in the configured app shell. Sends an admin to `/setup` while
 * onboarding is open and not minimized. A Requester or Viewer stays where they
 * are: setup writes swarm config. A token-bound tab waits for a whoami answer
 * from this page load before it decides (`useCanPrompt`), so neither a
 * non-admin nor a demoted admin with a persisted admin answer sees `/setup`
 * flash by. An older API sends no grants: its users get no redirect. It is
 * also the one poller of the onboarding query in the shell, so the pill and
 * the home card stay current.
 */
export function OnboardingRedirect() {
  const { config, pendingConnection } = useConfig();
  const fromSetup = new URLSearchParams(useLocation().search).has(FROM_SETUP_PARAM);
  const { data, dataUpdatedAt, isFetchedAfterMount } = useOnboarding({
    // No polling once onboarding is finished, dismissed, or absent.
    refetchInterval: (query) => (isOnboardingOpen(query.state.data) ? 30_000 : false),
  });
  const [mountedAt] = useState(Date.now);
  const canSetup = useCanPrompt("config.write.any");

  // Record the marker after render. This render already skips the redirect.
  useEffect(() => {
    if (fromSetup) markSetupVisited(config.apiUrl);
  }, [fromSetup, config.apiUrl]);

  if (fromSetup || setupVisited.has(config.apiUrl) || pendingConnection || !data) return null;
  if (!canSetup) return null;
  // Decide on a payload fetched after this mount, never on the persisted
  // cache: hydration can count as "fetched after mount" without a request,
  // so the timestamp check backs up `isFetchedAfterMount`.
  if (!isFetchedAfterMount || dataUpdatedAt < mountedAt) return null;
  if (!isOnboardingOpen(data) || data.state.minimizedAt) return null;
  return <Navigate to="/setup" replace />;
}
