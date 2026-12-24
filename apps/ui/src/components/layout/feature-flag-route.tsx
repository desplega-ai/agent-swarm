import { CircleAlert } from "lucide-react";
import type { ReactNode } from "react";
import { Navigate } from "react-router-dom";
import { EmptyState } from "@/components/shared/empty-state";
import { PageSkeleton } from "@/components/shared/page-skeleton";
import { Button } from "@/components/ui/button";
import { type FeatureFlag, useFeatureFlag } from "@/lib/feature-flags";
import { useFirstVisiblePath } from "./app-sidebar";

/**
 * Wraps the routes of a feature behind a flag. While the flag is off, the route goes to the first
 * page the caller sees, as `SectionRoute` does for a page outside the role.
 */
export function FeatureFlagRoute({ flag, children }: { flag: FeatureFlag; children: ReactNode }) {
  const gate = useFeatureFlag(flag);
  const target = useFirstVisiblePath();
  if (gate.open) return children;
  // The configuration did not load: the flag is unknown, so the page says so and waits.
  if (gate.failed) {
    return (
      <EmptyState
        icon={CircleAlert}
        title="This page did not load"
        description="The dashboard could not read the configuration of the swarm."
        action={
          <Button type="button" size="sm" variant="outline" onClick={gate.retry}>
            Try again
          </Button>
        }
      />
    );
  }
  // The flag or the first page is still unknown: wait.
  if (gate.loading || target === null) return <PageSkeleton />;
  return <Navigate to={target} replace />;
}
