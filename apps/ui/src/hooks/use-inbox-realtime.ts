/**
 * The inbox channel of the swarm: one event without data says that something changed for somebody.
 * The page then reads its list again. Without the channel (an older server), polling does it.
 */

import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api } from "@/api/client";
import { loadsNextPage } from "@/api/hooks/use-inbox";
import { PresenceClient } from "@/lib/comb/presence-client";
import { appTicket } from "./use-app-realtime";

/** All open pages get the event at once: each one waits a random part of this time. */
const SPREAD_MS = 1_000;
/** From the start of one read to the start of the next: a busy swarm sends an event each second. */
const READ_GAP_MS = 5_000;

/** Keeps the open lists of this person fresh. True while the channel works. */
export function useInboxRealtime(userId: string): boolean {
  const queryClient = useQueryClient();
  const [live, setLive] = useState(false);
  useEffect(() => {
    const queryKey = ["inbox", userId];
    let timer: number | undefined;
    let isStopped = false;
    let changedAgain = false;
    let readAt = 0;
    const read = async () => {
      changedAgain = false;
      readAt = Date.now();
      await queryClient.refetchQueries({
        queryKey,
        type: "active",
        predicate: (query) => {
          const isLoading = loadsNextPage(query);
          // Then it is read after its page.
          changedAgain ||= isLoading;
          return !isLoading;
        },
      });
      timer = undefined;
      if (changedAgain) onChange();
    };
    const onChange = () => {
      if (isStopped) return;
      // A change during a read starts one more after it. It does not cancel the read.
      changedAgain = timer !== undefined;
      timer ??= window.setTimeout(
        read,
        Math.max(Math.random() * SPREAD_MS, readAt + READ_GAP_MS - Date.now()),
      );
    };
    const client = new PresenceClient({
      getTicket: appTicket,
      socketUrl: (ticket) => api.realtimeSocketUrl(ticket),
      channels: [{ namespace: "inbox", name: "changed" }],
      onStatus: (status) => {
        if (status !== "open") setLive(false);
      },
      onChannel: () => {
        // The first event comes with each connection: it also covers what the page missed before.
        setLive(true);
        // A hidden page reads when the person comes back to it.
        if (document.hidden) void queryClient.invalidateQueries({ queryKey, refetchType: "none" });
        else onChange();
      },
    });
    client.start();
    return () => {
      isStopped = true;
      window.clearTimeout(timer);
      client.stop();
    };
  }, [queryClient, userId]);
  return live;
}
