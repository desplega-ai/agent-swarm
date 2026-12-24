import { useQuery } from "@tanstack/react-query";
import { api } from "../client";
import { LIVE_POLL_MS } from "./live-poll";

/** What waits for this person (`GET /api/inbox`). Nothing is sent without a person. */
export function useInbox(userId: string | null) {
  return useQuery({
    queryKey: ["inbox", userId],
    queryFn: () => api.fetchInbox(),
    enabled: userId !== null,
    refetchInterval: LIVE_POLL_MS,
    // The page renders on each answer of the API, also an equal one: "2m ago" must not stand still.
    notifyOnChangeProps: ["data", "dataUpdatedAt", "isError"],
  });
}
