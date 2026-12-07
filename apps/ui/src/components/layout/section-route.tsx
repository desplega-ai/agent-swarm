import type { ReactNode } from "react";
import { Navigate, useParams } from "react-router-dom";
import { type RouteSection, resolveSections } from "@/lib/command-palette/route-meta";
import { canSeeSomeWithGrants, useGrantsState } from "@/lib/use-can";
import { useFirstVisiblePath } from "./app-sidebar";

/**
 * Wraps the route of a dashboard page. When the caller's role does not list
 * `section`, it goes to the first page the caller sees, in sidebar order.
 * `useCanSeeHref` reads `section` from the route table too.
 *
 * whoami is persisted, so after a reload the grants can be old. The redirect
 * waits for a successful answer from this page load: a page that the role
 * just got must not bounce, and a failed refetch decides nothing.
 */
export function SectionRoute({
  section,
  children,
}: {
  section: RouteSection;
  children: ReactNode;
}) {
  const params = useParams();
  const state = useGrantsState();
  const target = useFirstVisiblePath();
  const sections = resolveSections(section, params);
  if (!state.fresh || canSeeSomeWithGrants(state.grants, sections, state)) return children;
  // The version or `/status` is still unknown: wait for the real first page.
  if (target === null) return null;
  return <Navigate to={target} replace />;
}
