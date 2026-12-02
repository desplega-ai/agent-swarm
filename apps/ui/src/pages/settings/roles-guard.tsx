import type { ReactNode } from "react";
import { UpgradeRequired } from "@/components/feature-gate/upgrade-required";
import { PageSkeleton } from "@/components/shared/page-skeleton";
import { useRolesGate } from "@/hooks/use-roles-gate";

/** Renders the Roles pages only on an API that serves role writes. */
export function RolesGuard({ children }: { children: ReactNode }) {
  const gate = useRolesGate();
  if (gate.supported) return children;
  if (gate.pending) return <PageSkeleton />;
  return (
    <UpgradeRequired
      feature="Roles"
      requiredVersion={gate.requiredVersion}
      currentVersion={gate.currentVersion}
    />
  );
}
