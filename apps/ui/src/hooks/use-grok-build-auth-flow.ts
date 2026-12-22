import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api } from "@/api/client";
import { poolKeysQueryKey, refreshCredentialQueries } from "@/api/hooks/use-pool-keys";
import type { GrokBuildAuthStartResponse } from "@/api/types";

export type GrokBuildFlow =
  | { phase: "idle" }
  | { phase: "starting" }
  | { phase: "pending"; flow: GrokBuildAuthStartResponse }
  | { phase: "complete"; email: string | null; keyExpiresAt: string | null }
  | { phase: "error"; error: string };

const POLL_MS = 2_000;
/** Consecutive failed status requests before the flow stops and offers "Try again". */
const MAX_POLL_ERRORS = 3;

/**
 * The Grok Build browser sign-in. The API server waits for the approval and
 * puts the key in the pool, so this only starts the sign-in, reads its status
 * and cancels it. Closing the panel does not cancel: an approval still counts.
 */
export function useGrokBuildAuthFlow() {
  const queryClient = useQueryClient();
  const [flow, setFlow] = useState<GrokBuildFlow>({ phase: "idle" });

  async function start(): Promise<void> {
    setFlow({ phase: "starting" });
    try {
      setFlow({ phase: "pending", flow: await api.startGrokBuildAuth() });
    } catch (err) {
      setFlow({
        phase: "error",
        error: err instanceof Error ? err.message : "Could not start the sign-in.",
      });
    }
  }

  async function cancel(): Promise<void> {
    if (flow.phase !== "pending") return;
    try {
      const { cancelled } = await api.cancelGrokBuildAuth(flow.flow.flowId);
      // Not cancelled: the approval came first, and the next status read shows the result.
      if (cancelled) setFlow({ phase: "idle" });
    } catch {
      setFlow({
        phase: "error",
        error: "Could not cancel the sign-in. It ends by itself within 10 minutes.",
      });
    }
  }

  useEffect(() => {
    if (flow.phase !== "pending") return;
    const { flowId } = flow.flow;
    let stopped = false;
    let errors = 0;
    let timer: number | undefined;

    const tick = async () => {
      try {
        const res = await api.fetchGrokBuildAuth(flowId);
        if (stopped) return;
        errors = 0;
        if (res.status === "complete") {
          setFlow({ phase: "complete", email: res.email, keyExpiresAt: res.keyExpiresAt });
          void refreshCredentialQueries(queryClient, poolKeysQueryKey("GROK_BUILD_API_KEY"));
          return;
        }
        if (res.status === "cancelled") {
          setFlow({ phase: "idle" });
          return;
        }
        if (res.status !== "pending") {
          const fallback =
            res.status === "expired" ? "The sign-in expired. Start again." : "Sign-in failed.";
          setFlow({ phase: "error", error: res.error || fallback });
          return;
        }
      } catch (err) {
        if (stopped) return;
        // One failed request can be transient. Several in a row mean the API is gone.
        errors += 1;
        if (errors >= MAX_POLL_ERRORS) {
          const detail = err instanceof Error ? ` ${err.message}` : "";
          setFlow({ phase: "error", error: `Could not check the sign-in.${detail}` });
          return;
        }
      }
      timer = window.setTimeout(tick, POLL_MS);
    };

    timer = window.setTimeout(tick, POLL_MS);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [flow, queryClient]);

  return { flow, start, cancel };
}
