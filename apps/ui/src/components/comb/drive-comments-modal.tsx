import { MessageSquare, Send } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { useAgentFsAccess, useFolderThreads } from "@/api/hooks/use-agent-fs";
import { OpenCommentsPanel } from "@/components/comb/folder-comments";
import { SendBatchPanel } from "@/components/comb/send-to-swarm";
import { useCombServiceUserId } from "@/components/comb/use-comb-service-user";
import { type DismissedSends, useDismissedSends } from "@/components/comb/use-dismissed-sends";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useAgentFs } from "@/contexts/agent-fs-context";
import type { CommentListEntry } from "@/lib/agent-fs/types";
import { myUnsent } from "@/lib/comb/batch";
import { setAll } from "@/lib/comb/bulk";
import type { CombLocation } from "@/lib/comb/paths";
import { cn } from "@/lib/utils";

type CommentsModalTab = "open" | "send";

interface CustomSendBatch {
  threads: CommentListEntry[];
  scopePath: string;
}

const NO_THREADS: CommentListEntry[] = [];

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function triggerMeta(openCount: number, unsentCount: number, dismissedCount: number) {
  if (openCount === 0) {
    return {
      ariaLabel: "Comments (none open)",
      tooltip: "No open comments in this drive",
    };
  }
  if (unsentCount > 0) {
    return {
      ariaLabel: `Comments (${openCount} open, ${unsentCount} unsent)`,
      tooltip: `${plural(openCount, "open comment")} · ${unsentCount} ready to send`,
    };
  }
  if (dismissedCount > 0) {
    return {
      ariaLabel: `Comments (${openCount} open, ${dismissedCount} dismissed)`,
      tooltip: `${plural(openCount, "open comment")} · ${dismissedCount} dismissed`,
    };
  }
  return {
    ariaLabel: `Comments (${openCount} open)`,
    tooltip: `Browse ${plural(openCount, "open comment")}`,
  };
}

/**
 * The top-right "Comments" button in the Comb header on every folder and file
 * view. Opens one unified modal with "Open comments" (browse across files,
 * filter by age, click to jump, resolve in bulk) and "Send to swarm" (review
 * unsent and dismissed comments, add a note, and send as one task). Hidden
 * when agent-fs lacks the `comment-path-prefix` feature.
 */
export function DriveCommentsButton({ location }: { location: CombLocation }) {
  const { features } = useAgentFs();
  const supported = features.has("comment-path-prefix");
  const access = useAgentFsAccess();
  const serviceUserId = useCombServiceUserId();
  const query = useFolderThreads(
    { orgId: location.orgId, driveId: location.driveId, path: "/" },
    supported,
  );
  const threads = query.data?.threads ?? NO_THREADS;
  const mine = useMemo(
    () => myUnsent(threads, access.userId, serviceUserId),
    [threads, access.userId, serviceUserId],
  );
  const dismissal = useDismissedSends(location);
  const activeCount = mine.filter((thread) => !dismissal.ids.has(thread.id)).length;
  const dismissedCount = mine.length - activeCount;
  const [open, setOpen] = useState(false);

  if (!supported) return null;

  const { ariaLabel, tooltip } = triggerMeta(threads.length, activeCount, dismissedCount);

  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="sm"
            aria-label={ariaLabel}
            className="shrink-0 gap-1.5 px-2"
            onClick={() => setOpen(true)}
          >
            <MessageSquare />
            <span className="hidden sm:inline">Comments</span>
            {threads.length > 0 ? (
              <span
                className={cn(
                  "inline-flex h-5 min-w-5 items-center justify-center rounded-full px-1.5 font-mono text-xs tabular-nums",
                  activeCount > 0
                    ? "bg-primary/15 font-medium text-primary"
                    : "bg-muted text-muted-foreground",
                )}
              >
                {threads.length}
              </span>
            ) : null}
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">{tooltip}</TooltipContent>
      </Tooltip>
      {open ? (
        <DriveCommentsModal
          location={location}
          threads={threads}
          truncated={query.data?.truncated ?? false}
          mine={mine}
          activeCount={activeCount}
          dismissal={dismissal}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

export interface DriveCommentsModalProps {
  location: CombLocation;
  threads: CommentListEntry[];
  truncated?: boolean;
  mine: CommentListEntry[];
  activeCount: number;
  dismissal: DismissedSends;
  initialTab?: CommentsModalTab;
  onClose: () => void;
}

/**
 * Unified modal for drive-wide open comments and sending batches to the swarm.
 * Keeps header, tabs, and footer pinned inside `max-h-[85dvh]` while long lists
 * scroll vertically with zero horizontal overflow.
 */
export function DriveCommentsModal({
  location,
  threads,
  truncated = false,
  mine,
  activeCount,
  dismissal,
  initialTab = "open",
  onClose,
}: DriveCommentsModalProps) {
  const [tab, setTab] = useState<CommentsModalTab>(initialTab);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [customBatch, setCustomBatch] = useState<CustomSendBatch | null>(null);
  const navigated = useRef(false);

  const folderPath = location.isFolder ? location.path : undefined;
  const sendKey = customBatch
    ? `custom:${customBatch.threads.map((thread) => thread.id).join(",")}`
    : "mine";

  const handleNavigate = () => {
    navigated.current = true;
    onClose();
  };

  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogContent
        className="flex max-h-[85dvh] flex-col overflow-hidden sm:max-w-2xl"
        // A file or comment link moved the page: do not pull focus back to the
        // header button, which would flash its tooltip over the opened file.
        onCloseAutoFocus={(event) => {
          if (!navigated.current) return;
          navigated.current = false;
          event.preventDefault();
        }}
      >
        <DialogHeader className="min-w-0 shrink-0">
          <DialogTitle>Comments</DialogTitle>
          <DialogDescription>
            Browse open comments across files or send unsent comments to the lead as one task.
          </DialogDescription>
        </DialogHeader>
        <Tabs
          value={tab}
          onValueChange={(value) => setTab(value as CommentsModalTab)}
          className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-hidden"
        >
          <TabsList className="grid w-full shrink-0 grid-cols-2">
            <TabsTrigger value="open">
              <MessageSquare aria-hidden />
              <span>Open comments</span>
              <span className="font-mono text-xs text-muted-foreground tabular-nums">
                {threads.length}
              </span>
            </TabsTrigger>
            <TabsTrigger value="send">
              <Send aria-hidden />
              <span>Send to swarm</span>
              {activeCount > 0 ? (
                <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-primary/15 px-1 font-mono text-meta font-medium text-primary tabular-nums">
                  {activeCount}
                </span>
              ) : null}
            </TabsTrigger>
          </TabsList>
          {/* Both tabs stay mounted so draft notes, unchecked selections, and filters survive tab switches. */}
          <TabsContent
            value="open"
            forceMount
            className="mt-0 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden data-[state=inactive]:hidden"
          >
            <OpenCommentsPanel
              drive={location}
              folderPath={folderPath}
              threads={threads}
              truncated={truncated}
              selected={selected}
              onSelectedChange={setSelected}
              onSendSelected={(picked, scopePath) => {
                setCustomBatch({ threads: picked, scopePath });
                setTab("send");
              }}
              onNavigate={handleNavigate}
              onClose={onClose}
            />
          </TabsContent>
          <TabsContent
            value="send"
            forceMount
            className="mt-0 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden data-[state=inactive]:hidden"
          >
            <SendBatchPanel
              key={sendKey}
              drive={location}
              scopePath={customBatch ? customBatch.scopePath : "/"}
              threads={customBatch ? customBatch.threads : mine}
              showPaths
              dismissal={customBatch ? undefined : dismissal}
              selectionNotice={
                customBatch ? (
                  <div className="flex min-w-0 items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
                    <span className="min-w-0 truncate">
                      Sending {plural(customBatch.threads.length, "comment")} picked from Open
                      comments.
                    </span>
                    <Button
                      size="xs"
                      variant="ghost"
                      className="shrink-0"
                      onClick={() => setCustomBatch(null)}
                    >
                      Show my unsent
                    </Button>
                  </div>
                ) : undefined
              }
              onSent={(sent) => setSelected((current) => setAll(current, sent, false))}
              onClose={onClose}
            />
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
