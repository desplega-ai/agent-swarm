import { useState } from "react";
import { useFeatureGate } from "@/api/hooks/use-feature-gate";
import { useStats } from "@/api/hooks/use-stats";
import { useConfig } from "@/hooks/use-config";
import { useGatePending } from "@/hooks/use-sessions-view";
import { RBAC_ROLES_MIN_VERSION } from "@/lib/rbac-roles";

/** Whether the API serves role writes. `pending` while the version check still runs. */
export function useRolesGate() {
  const { apiUrl } = useConfig().config;
  const gate = useFeatureGate(RBAC_ROLES_MIN_VERSION);
  const pending = useGatePending(gate);
  // A failed version or stats poll closes the gate. Once the API confirmed support,
  // keep it open: an editor with unsaved edits must survive an API restart.
  const [confirmed, setConfirmed] = useState<string | null>(null);
  if (gate.supported && confirmed !== apiUrl) setConfirmed(apiUrl);
  // A fresh answer from an older API does close it.
  const stats = useStats();
  const refused =
    !gate.supported && !gate.isError && !pending && !stats.isError && gate.currentVersion !== null;
  if (refused && confirmed !== null) setConfirmed(null);

  return {
    supported: gate.supported || confirmed === apiUrl,
    pending,
    /** The version check failed, so the API can be older or newer. */
    isError: gate.isError,
    requiredVersion: gate.requiredVersion,
    currentVersion: gate.currentVersion,
  };
}
