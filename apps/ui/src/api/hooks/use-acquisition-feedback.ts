import { useState } from "react";
import { useSubmitFeedback } from "@/api/hooks/use-feedback";
import { useStatus } from "@/api/hooks/use-status";
import { isUiTelemetryEnabled } from "@/api/hooks/use-ui-telemetry";
import { useCurrentUser } from "@/contexts/current-user-context";
import { type AcquisitionSurface, acquisitionFeedback } from "@/lib/acquisition-feedback";
import type { AcquisitionSource, StoredAiAssistant } from "@/lib/company-profile";
import { randomUUID } from "@/lib/uuid";

/**
 * Post a saved acquisition answer to the feedback channel. One submission ID
 * per mount, so the proxy turns a changed answer into an update line of the
 * same post. Fire-and-forget: the answer is already stored on the swarm.
 * The submission carries the user ID, so a surface accepts a pick only once
 * `ready` is true: a pick made while the identity loads would store with no post.
 */
export function useSubmitAcquisitionSource(surface: AcquisitionSurface) {
  const submit = useSubmitFeedback();
  const status = useStatus({ pollIntervalMs: 0 });
  const { userId } = useCurrentUser();
  const [submissionId] = useState(randomUUID);
  const notify = (
    source: AcquisitionSource,
    detail = "",
    assistant: StoredAiAssistant | null = null,
  ) => {
    if (!userId) return;
    submit.mutate(
      acquisitionFeedback({
        submissionId,
        userId,
        source,
        detail,
        assistant,
        surface,
        orgName: isUiTelemetryEnabled(status.data) ? (status.data?.identity.name ?? null) : null,
        swarmVersion: __APP_VERSION__,
      }),
    );
  };
  return { ready: userId !== null, notify };
}
