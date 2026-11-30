import { type ReactNode, useState } from "react";
import { useFeatureGate } from "@/api/hooks/use-feature-gate";
import { UpgradeRequired } from "@/components/feature-gate/upgrade-required";
import { PageSkeleton } from "@/components/shared/page-skeleton";
import { useConfig } from "@/hooks/use-config";
import { useGatePending } from "@/hooks/use-sessions-view";
import { RBAC_ROLES_MIN_VERSION } from "@/lib/rbac-roles";

/** Renders the Roles pages only on an API that serves role writes. */
export function RolesGuard({ children }: { children: ReactNode }) {
  const { apiUrl } = useConfig().config;
  const gate = useFeatureGate(RBAC_ROLES_MIN_VERSION);
  const pending = useGatePending(gate);
  // A failed version or stats poll closes the gate. Once the API confirmed support,
  // keep the page: an editor with unsaved edits must survive an API restart.
  const [confirmed, setConfirmed] = useState<string | null>(null);
  if (gate.supported && confirmed !== apiUrl) setConfirmed(apiUrl);

  if (gate.supported || confirmed === apiUrl) return children;
  if (pending) return <PageSkeleton />;
  return (
    <UpgradeRequired
      feature="Roles"
      requiredVersion={gate.requiredVersion}
      currentVersion={gate.currentVersion}
    />
  );
}
