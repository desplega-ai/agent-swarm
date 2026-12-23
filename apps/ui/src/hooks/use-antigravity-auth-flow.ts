import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { api } from "@/api/client";
import { ANTIGRAVITY_ACCOUNTS_QUERY_KEY } from "@/api/hooks/use-antigravity-accounts";
import { ONBOARDING_QUERY_KEY } from "@/api/hooks/use-onboarding";
import type { AntigravityAuthStartResponse } from "@/api/types";

export type AntigravityFlow =
  | { phase: "idle" }
  | { phase: "starting" }
  | { phase: "awaiting_code"; flow: AntigravityAuthStartResponse }
  | {
      phase: "awaiting_plan";
      flow: AntigravityAuthStartResponse;
      plans: string[];
      submitting?: boolean;
    }
  | { phase: "completing"; flow: AntigravityAuthStartResponse }
  | { phase: "complete"; slot?: number; email?: string | null }
  | { phase: "error"; error: string };

/**
 * Interactive Antigravity Google OAuth flow:
 * 1. `POST /api/antigravity-oauth/auth` -> receives the Google OAuth URL.
 * 2. User opens the link, signs in, and pastes the authorization code or callback URL.
 * 3. `POST /api/antigravity-oauth/auth/:flowId/complete` -> stores credentials and refreshes accounts.
 */
export function useAntigravityAuthFlow(onComplete?: () => void) {
  const queryClient = useQueryClient();
  const [flow, setFlow] = useState<AntigravityFlow>({ phase: "idle" });
  const activeFlowIdRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const startSeqRef = useRef(0);
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      startSeqRef.current += 1;
      if (activeFlowIdRef.current) {
        const id = activeFlowIdRef.current;
        activeFlowIdRef.current = null;
        void api.cancelAntigravityAuth(id);
      }
    };
  }, []);

  async function start(): Promise<boolean> {
    const seq = ++startSeqRef.current;
    if (activeFlowIdRef.current) {
      const prev = activeFlowIdRef.current;
      activeFlowIdRef.current = null;
      void api.cancelAntigravityAuth(prev);
    }
    setFlow({ phase: "starting" });
    try {
      const started = await api.startAntigravityAuth();
      if (!mountedRef.current || startSeqRef.current !== seq) {
        void api.cancelAntigravityAuth(started.flowId);
        return false;
      }
      activeFlowIdRef.current = started.flowId;
      setFlow({ phase: "awaiting_code", flow: started });
      return true;
    } catch (err) {
      if (!mountedRef.current || startSeqRef.current !== seq) return false;
      setFlow({
        phase: "error",
        error: err instanceof Error ? err.message : "Could not start Google sign-in.",
      });
      return false;
    }
  }

  async function complete(input: string | number): Promise<boolean> {
    const choosing = flow.phase === "awaiting_plan";
    if (
      choosing
        ? flow.submitting || typeof input !== "number"
        : flow.phase !== "awaiting_code" || typeof input !== "string" || !input.trim()
    ) {
      return false;
    }
    if (flow.phase !== "awaiting_code" && flow.phase !== "awaiting_plan") return false;
    const current = flow.flow;
    const seq = startSeqRef.current;
    setFlow(choosing ? { ...flow, submitting: true } : { phase: "completing", flow: current });
    try {
      const result = await api.completeAntigravityAuth(current.flowId, input);
      if (!mountedRef.current || startSeqRef.current !== seq) return false;
      if (result.status === "select_plan" && result.plans?.length) {
        setFlow({ phase: "awaiting_plan", flow: current, plans: result.plans });
        return true;
      }
      activeFlowIdRef.current = null;
      if (result.status === "complete") {
        setFlow({ phase: "complete", slot: result.slot, email: result.email });
        onCompleteRef.current?.();
        void queryClient.invalidateQueries({ queryKey: ONBOARDING_QUERY_KEY });
        void queryClient.invalidateQueries({ queryKey: ["configs"] });
        void queryClient.invalidateQueries({ queryKey: ANTIGRAVITY_ACCOUNTS_QUERY_KEY });
        return true;
      }
      setFlow({ phase: "error", error: result.error || "Antigravity sign-in failed." });
      return false;
    } catch (err) {
      if (!mountedRef.current || startSeqRef.current !== seq) return false;
      void api.cancelAntigravityAuth(current.flowId);
      activeFlowIdRef.current = null;
      setFlow({
        phase: "error",
        error: err instanceof Error ? err.message : "Antigravity sign-in failed.",
      });
      return false;
    }
  }

  async function cancel(): Promise<void> {
    startSeqRef.current += 1;
    if (activeFlowIdRef.current) {
      const id = activeFlowIdRef.current;
      activeFlowIdRef.current = null;
      await api.cancelAntigravityAuth(id).catch(() => {});
    }
    setFlow({ phase: "idle" });
  }

  return { flow, start, complete, cancel, reset: () => setFlow({ phase: "idle" }) };
}
