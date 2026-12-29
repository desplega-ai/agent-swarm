import type { RuntimeInstance } from "@/api/types";

export type RuntimeLiveness = "live" | "stale" | "offline";

export function runtimeLiveness(
  instance: Pick<RuntimeInstance, "status" | "isLive">,
): RuntimeLiveness {
  if (instance.isLive) return "live";
  return instance.status === "active" ? "stale" : "offline";
}

export const RUNTIME_LIVENESS_TONE: Record<
  RuntimeLiveness,
  { label: string; dot: string; badge: string }
> = {
  live: {
    label: "Live",
    dot: "bg-status-success",
    badge: "border-status-success/30 text-status-success-strong",
  },
  stale: {
    label: "Stale",
    dot: "bg-status-warning",
    badge: "border-status-warning/30 text-status-warning-strong",
  },
  offline: {
    label: "Offline",
    dot: "bg-status-neutral",
    badge: "border-status-neutral/30 text-status-neutral-strong",
  },
};

export function runtimeLivenessHelp(
  liveness: RuntimeLiveness,
  staleThresholdMinutes?: number,
): string {
  const window = staleThresholdMinutes ? `${staleThresholdMinutes} minutes` : "few minutes";
  switch (liveness) {
    case "live":
      return `Reported in the last ${window} and can take new work.`;
    case "stale":
      return `No report in the last ${window}. It gets no new work until it registers again. Work in progress can still finish.`;
    case "offline":
      return "The process closed. It must register again to go live.";
  }
}

export type RuntimeCredentialState = "ready" | "waiting" | "unreported";

export function runtimeCredentialState(
  credentialReady: boolean | null | undefined,
): RuntimeCredentialState {
  if (credentialReady === true) return "ready";
  if (credentialReady === false) return "waiting";
  return "unreported";
}

export const RUNTIME_CREDENTIAL_TONE: Record<
  RuntimeCredentialState,
  { label: string; badge: string; help: string }
> = {
  ready: {
    label: "Ready",
    badge: "border-status-success/30 text-status-success-strong",
    help: "This runtime has its credentials.",
  },
  waiting: {
    label: "Waiting",
    badge: "border-status-pending/30 text-status-pending-strong",
    help: "This runtime cannot work until it gets its credentials.",
  },
  unreported: {
    label: "Not reported",
    badge: "border-status-neutral/30 text-status-neutral-strong",
    help: "No credential report yet, for example because CRED_CHECK_DISABLE is set. It still gets work.",
  },
};

export function formatSlots(count: number): string {
  return `${count} slot${count === 1 ? "" : "s"}`;
}

export function shortRuntimeId(id: string): string {
  return id.length > 8 ? `${id.slice(0, 8)}…` : id;
}
