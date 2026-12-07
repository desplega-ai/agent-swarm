/**
 * Bulk credential-status hook (Phase 6 ≥1.76.0). Wraps
 * `GET /api/agents/credential-status?status=waiting_for_credentials` (the
 * bulk `credential-status` route in `src/http/agents.ts`) for Needs you on Home.
 *
 * Polled at `LIVE_POLL_MS` unless `refetchInterval` replaces it.
 */

import { useQuery } from "@tanstack/react-query";
import { api } from "../client";
import type { CredentialMissingAgent } from "../types";
import { LIVE_POLL_MS } from "./live-poll";

export function useCredentialMissingAgents(options?: {
  enabled?: boolean;
  refetchInterval?: number;
}) {
  return useQuery<CredentialMissingAgent[]>({
    queryKey: ["credential-missing-agents"],
    queryFn: () => api.listCredentialMissingAgents(),
    enabled: options?.enabled ?? true,
    refetchInterval: options?.refetchInterval ?? LIVE_POLL_MS,
  });
}
