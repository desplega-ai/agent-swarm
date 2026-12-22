/**
 * Sessions surface (≥2.5.1): `/sessions` and `/sessions/:rootTaskId`.
 *
 * The router sends both paths here, so the sessions shell stays mounted
 * when the focused session changes. Below 768 px the view is the phone
 * stack (`MobileSessions`); otherwise it is the desktop shell with the
 * group tree, tabs, and one optional split.
 */

import { useFeatureGate, useGatePending } from "@/api/hooks/use-feature-gate";
import { UpgradeRequired } from "@/components/feature-gate/upgrade-required";
import { MobileSessions } from "@/components/sessions-v2/mobile/mobile-sessions";
import { SessionsV2Shell } from "@/components/sessions-v2/sessions-v2-shell";
import { PageSkeleton } from "@/components/shared/page-skeleton";
import { useIsPhone } from "@/hooks/use-mobile";
import { SESSIONS_V2_MIN_VERSION } from "@/lib/sessions-v2";

export default function SessionsPage() {
  const gate = useFeatureGate(SESSIONS_V2_MIN_VERSION);
  const pending = useGatePending(gate);
  const phone = useIsPhone();

  if (pending) return <PageSkeleton />;
  if (!gate.supported) {
    return (
      <UpgradeRequired
        feature="Sessions"
        requiredVersion={gate.requiredVersion}
        currentVersion={gate.currentVersion}
      />
    );
  }

  // Crossing 768 px swaps the whole view (accepted, plan Phase 9): the
  // selection, open menus and sheets, and an unsent draft do not carry
  // over. The URL does, so the same session stays open.
  return phone ? <MobileSessions /> : <SessionsV2Shell />;
}
