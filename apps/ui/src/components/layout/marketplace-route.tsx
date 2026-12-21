import type { ReactNode } from "react";
import { Navigate } from "react-router-dom";
import { PageSkeleton } from "@/components/shared/page-skeleton";
import { useFeatureFlag } from "@/lib/feature-flags";
import { useFirstVisiblePath } from "./app-sidebar";

/**
 * Wraps the Marketplace routes. While the `AS_FF_MARKETPLACE` feature flag is off, the route goes to the first
 * page the caller sees, as `SectionRoute` does for a page outside the role.
 */
export function MarketplaceRoute({ children }: { children: ReactNode }) {
  const gate = useFeatureFlag("MARKETPLACE");
  const target = useFirstVisiblePath();
  if (gate.open) return children;
  // The flag or the first page is still unknown: wait.
  if (gate.loading || target === null) return <PageSkeleton />;
  return <Navigate to={target} replace />;
}
