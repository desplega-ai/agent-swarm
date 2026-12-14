import { skipToken, useQuery } from "@tanstack/react-query";
import { api } from "@/api/client";
import type { VcsLinkState } from "@/api/types";
import type { VcsRef } from "@/lib/swarm-links";

// The route's cap per request.
const MAX_BATCH = 100;

type Waiter = { ref: VcsRef; resolve: (state: VcsLinkState) => void; reject: (e: unknown) => void };
let queue: Waiter[] = [];

/** Sends every ref asked for in the same tick in one request: a message full of chips is one call. */
function flush() {
  const batch = queue;
  queue = [];
  for (let start = 0; start < batch.length; start += MAX_BATCH) {
    const slice = batch.slice(start, start + MAX_BATCH);
    api.getVcsLinkStates(slice.map((waiter) => waiter.ref)).then(
      (states) => {
        for (const [i, waiter] of slice.entries()) {
          const state = states[i];
          if (state) waiter.resolve(state);
          else waiter.reject(new Error("missing link state"));
        }
      },
      (error) => {
        for (const waiter of slice) waiter.reject(error);
      },
    );
  }
}

function loadVcsLinkState(ref: VcsRef): Promise<VcsLinkState> {
  return new Promise((resolve, reject) => {
    queue.push({ ref, resolve, reject });
    if (queue.length === 1) setTimeout(flush, 0);
  });
}

/** The live state of a PR/MR or issue link; undefined while loading, on error, or for a null ref. */
export function useVcsLinkState(ref: VcsRef | null): VcsLinkState | undefined {
  return useQuery({
    queryKey: ["vcs-link-state", ref?.provider, ref?.repo, ref?.kind, ref?.number],
    queryFn: ref ? () => loadVcsLinkState(ref) : skipToken,
    staleTime: 60_000,
    // Running CI is the one state worth watching while the chip is on screen.
    refetchInterval: (query) => (query.state.data?.ci === "pending" ? 60_000 : false),
    retry: false,
  }).data;
}
