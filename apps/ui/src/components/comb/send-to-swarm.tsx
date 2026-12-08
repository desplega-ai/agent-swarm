import { Send, Undo2, X } from "lucide-react";
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { CombSendError } from "@/api/client";
import { useSendCombReviewBatch } from "@/api/hooks/use-agent-fs";
import type { CombRepairedComment, CombSkippedComment, CombSkipReason } from "@/api/types";
import { SwarmMarkedText } from "@/components/comb/comment-thread";
import { useAuthorLabel } from "@/components/comb/use-author-label";
import { useCombServiceUserId } from "@/components/comb/use-comb-service-user";
import type { DismissedSends } from "@/components/comb/use-dismissed-sends";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { CommentListEntry } from "@/lib/agent-fs/types";
import {
  batchNote,
  COMB_BATCH_MAX,
  COMB_NOTE_MAX,
  canSendThread,
  eligibleForBatch,
  groupByFile,
  leadNote,
  sendFailure,
} from "@/lib/comb/batch";
import { selectionState } from "@/lib/comb/bulk";
import { commentCombPath, lineRangeLabel } from "@/lib/comb/comments";
import type { DrivePath } from "@/lib/comb/paths";

interface ReviewDestination {
  id: string;
  kind: "session" | "task";
  title: string;
}

type Drive = { orgId: string; driveId: string };

const NO_IDS: ReadonlySet<string> = new Set();

const SKIP_LABELS: Record<CombSkipReason, string> = {
  "not-found": "not found",
  reply: "a reply",
  resolved: "resolved",
  "already-sent": "already sent",
};

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

/** "Left out: 2 already sent, 1 resolved." for the toast. */
function skippedSummary(skipped: CombSkippedComment[]): string | undefined {
  if (skipped.length === 0) return undefined;
  const counts = new Map<CombSkipReason, number>();
  for (const item of skipped) counts.set(item.reason, (counts.get(item.reason) ?? 0) + 1);
  const parts = [...counts].map(([reason, count]) => `${count} ${SKIP_LABELS[reason]}`);
  return `Left out: ${parts.join(", ")}.`;
}

function repairedSummary(repaired: CombRepairedComment[]): string | undefined {
  if (repaired.length === 0) return undefined;
  return `Posted the missing task link on ${plural(repaired.length, "earlier comment")}.`;
}

/**
 * `useSendCombReviewBatch` with the result toasts. A send that only repaired
 * the missing replies of an earlier send (no new task) links that task.
 */
function useSendToSwarm(drive: Drive) {
  const navigate = useNavigate();
  const openTask = (taskId: string) => ({
    label: "Open task",
    onClick: () => navigate(`/tasks/${taskId}`),
  });
  return useSendCombReviewBatch(drive, {
    onSuccess: ({ taskId, sent, skipped, repaired, lead }) => {
      const description =
        [leadNote(lead), skippedSummary(skipped), repairedSummary(repaired)]
          .filter(Boolean)
          .join(" ") || undefined;
      const linked = taskId ?? repaired[0]?.taskId;
      toast.success(
        taskId
          ? `Sent ${plural(sent.length, "comment")} · task ${taskId.slice(0, 8)}`
          : "Already sent to the swarm",
        { description, action: linked ? openTask(linked) : undefined },
      );
    },
    onError: (error) => {
      const skipped = error instanceof CombSendError ? error.skipped : [];
      const tasks = [...new Set(skipped.flatMap((item) => (item.taskId ? [item.taskId] : [])))];
      const failure =
        error instanceof CombSendError
          ? sendFailure(error.status, error.message)
          : { title: "Could not send to the swarm", description: error.message };
      toast.error(failure.title, {
        description: skippedSummary(skipped) ?? failure.description,
        action: tasks.length === 1 ? openTask(tasks[0] as string) : undefined,
      });
    },
  });
}

/**
 * Thread action (the comment rail's `threadActions`): "Send to swarm" on an
 * open root comment that was not sent yet, with a confirm popover.
 */
export function SendThreadButton({ file, thread }: { file: DrivePath; thread: CommentListEntry }) {
  const serviceUserId = useCombServiceUserId();
  const send = useSendToSwarm(file);
  const [open, setOpen] = useState(false);
  if (!canSendThread(thread, serviceUserId)) return null;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          size="xs"
          variant="ghost"
          className="text-muted-foreground"
          // The card selects itself on click. This button does not.
          onClick={(event) => event.stopPropagation()}
        >
          <Send />
          Send to swarm
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="flex w-64 flex-col gap-3"
        // A portal still bubbles React events to the card.
        onClick={(event) => event.stopPropagation()}
      >
        <p className="text-sm">
          Send this comment to the lead as a task? The comment gets a reply with the task link.
        </p>
        <div className="flex justify-end gap-2">
          <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button
            size="sm"
            disabled={send.isPending}
            onClick={() =>
              send.mutate(
                { commentIds: [thread.id], scopePath: file.path },
                { onSettled: () => setOpen(false) },
              )
            }
          >
            <Send />
            Send
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

/**
 * "Send to swarm" for a file: the primary button of the rail's send bar (the
 * bar shows the count). It offers the open root comments not sent yet and is
 * hidden when there are none. The dialog lets the human uncheck some and add
 * a note for the lead. Drive-wide sends use `SendBatchPanel` inside the
 * unified `Comments` modal.
 */
export function SendBatchButton({
  drive,
  scopePath,
  threads,
  destination,
}: {
  destination?: ReviewDestination;
  drive: Drive;
  /** The file path the batch is sent from. */
  scopePath: string;
  threads: ReadonlyArray<CommentListEntry>;
}) {
  const serviceUserId = useCombServiceUserId();
  const eligible = useMemo(
    () => eligibleForBatch(threads, serviceUserId),
    [threads, serviceUserId],
  );
  const [open, setOpen] = useState(false);
  const label = destination ? `Send to ${destination.kind}` : "Send to swarm";

  return (
    <>
      {eligible.length > 0 ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              size="sm"
              aria-label={`${label} (${eligible.length})`}
              className="shrink-0"
              onClick={() => setOpen(true)}
            >
              <Send />
              {label}
            </Button>
          </TooltipTrigger>
          <TooltipContent>
            {destination
              ? `Follow up on ${destination.title}`
              : "Send the open comments to the lead as one task"}
          </TooltipContent>
        </Tooltip>
      ) : null}
      {/* Stays mounted while the list refreshes under it. */}
      {open ? (
        <SendBatchDialog
          drive={drive}
          scopePath={scopePath}
          destination={destination}
          threads={eligible}
          showPaths={false}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

export interface SendBatchPanelProps {
  drive: Drive;
  scopePath: string;
  threads: CommentListEntry[];
  /** List each comment's file (a folder or drive batch). */
  showPaths: boolean;
  /**
   * The send tray's dismissed comments. Given: each comment, file, and the
   * whole list get a Dismiss button, `threads` may hold dismissed ones (they
   * list apart, with Restore), and dismissed comments are never sent.
   */
  dismissal?: DismissedSends;
  destination?: ReviewDestination;
  /** Optional context banner above the comment list (for example a selection from Open comments). */
  selectionNotice?: ReactNode;
  /** After a send that landed, with the ids the swarm took, before `onClose`. */
  onSent?: (sent: string[]) => void;
  onClose: () => void;
}

/**
 * Reusable batch send body + footer shared by the standalone `SendBatchDialog`
 * (file rail, link preview) and the "Send to swarm" tab of the drive-wide
 * `Comments` modal. Constrained to `min-w-0` and flex scrolling so long file
 * paths and tall lists never overflow horizontally or clip the footer.
 */
export function SendBatchPanel({
  drive,
  scopePath,
  threads,
  showPaths,
  dismissal,
  destination,
  selectionNotice,
  onSent,
  onClose,
}: SendBatchPanelProps) {
  const send = useSendToSwarm(drive);
  const authorLabel = useAuthorLabel(drive);
  const hidden = dismissal?.ids ?? NO_IDS;
  const active = useMemo(
    () => threads.filter((thread) => !hidden.has(thread.id)),
    [threads, hidden],
  );
  const dismissedHere = useMemo(
    () => threads.filter((thread) => hidden.has(thread.id)),
    [threads, hidden],
  );
  // One send carries at most COMB_BATCH_MAX comments: the first ones start checked, the rest wait.
  const seeded = useRef(threads.length > 0);
  const [checked, setChecked] = useState(
    () =>
      new Set(
        threads
          .filter((thread) => !hidden.has(thread.id))
          .slice(0, COMB_BATCH_MAX)
          .map((thread) => thread.id),
      ),
  );
  const selected = active.filter((thread) => checked.has(thread.id));
  const full = selected.length >= COMB_BATCH_MAX;
  // The last dismiss, for Undo.
  const [lastDismissed, setLastDismissed] = useState<string[]>([]);
  // Opened with nothing left to send: expand the dismissed list right away.
  const [showDismissed, setShowDismissed] = useState(
    () => dismissedHere.length > 0 && active.length === 0,
  );
  // If force-mounted while the drive comments query was still pending, seed once when rows arrive.
  useEffect(() => {
    if (seeded.current || threads.length === 0) return;
    seeded.current = true;
    const initialActive = threads.filter((thread) => !hidden.has(thread.id));
    const initialDismissed = threads.filter((thread) => hidden.has(thread.id));
    setChecked(new Set(initialActive.slice(0, COMB_BATCH_MAX).map((thread) => thread.id)));
    if (initialDismissed.length > 0 && initialActive.length === 0) {
      setShowDismissed(true);
    }
  }, [threads, hidden]);
  const [note, setNote] = useState("");
  const noteId = useId();

  // Checks or unchecks `ids`. Checking stops at COMB_BATCH_MAX active comments.
  const toggleMany = (ids: readonly string[], on: boolean) =>
    setChecked((current) => {
      const activeIds = new Set(active.map((thread) => thread.id));
      const next = new Set<string>();
      for (const id of current) {
        if (activeIds.has(id)) next.add(id);
      }
      for (const id of ids) {
        if (!on) next.delete(id);
        else if (next.size < COMB_BATCH_MAX) next.add(id);
      }
      return next;
    });

  // Dismissing unchecks. Restoring checks again, up to COMB_BATCH_MAX.
  const dismiss = (ids: readonly string[]) => {
    if (!dismissal || ids.length === 0) return;
    dismissal.dismiss(ids);
    toggleMany(ids, false);
    setLastDismissed([...ids]);
  };
  const restore = (ids: readonly string[]) => {
    if (!dismissal) return;
    dismissal.restore(ids);
    toggleMany(ids, true);
    setLastDismissed((last) => last.filter((id) => !ids.includes(id)));
  };

  const row = (thread: CommentListEntry) => {
    const on = checked.has(thread.id);
    return (
      <li key={thread.id} className="flex min-w-0 items-start">
        <label className="hover-linger flex min-w-0 flex-1 items-start gap-2.5 px-3 py-2 transition-colors hover:bg-accent/50">
          <Checkbox
            checked={on}
            disabled={full && !on}
            onCheckedChange={(value) => toggleMany([thread.id], value === true)}
            className="mt-0.5 shrink-0"
          />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="flex min-w-0 items-baseline gap-1.5 text-xs text-muted-foreground">
              <span className="min-w-0 truncate font-medium text-foreground">
                {thread.authorDisplayName || authorLabel(thread.author)}
              </span>
              <span className="shrink-0 font-mono text-meta">
                {lineRangeLabel(thread.lineStart, thread.lineEnd) ?? "File"}
              </span>
            </span>
            <span className="line-clamp-2 min-w-0 text-sm wrap-anywhere">
              <SwarmMarkedText text={thread.body} />
            </span>
          </span>
        </label>
        {dismissal ? (
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="Dismiss this comment"
            title="Dismiss: not sent, stays on the file"
            className="mt-1.5 mr-2 shrink-0 text-muted-foreground"
            onClick={() => dismiss([thread.id])}
          >
            <X />
          </Button>
        ) : null}
      </li>
    );
  };

  const dismissedRow = (thread: CommentListEntry) => {
    const path = commentCombPath(thread.path);
    const line = lineRangeLabel(thread.lineStart, thread.lineEnd) ?? "File";
    return (
      <li key={thread.id} className="flex min-w-0 items-start gap-2.5 px-3 py-2">
        <span className="flex min-w-0 flex-1 flex-col gap-0.5 text-muted-foreground">
          <span className="flex min-w-0 items-center gap-1.5 font-mono text-meta">
            {showPaths ? (
              <span className="min-w-0 truncate" title={path}>
                {path}
              </span>
            ) : null}
            <span className="shrink-0">{showPaths ? `· ${line}` : line}</span>
          </span>
          <span className="line-clamp-1 min-w-0 text-sm wrap-anywhere">
            <SwarmMarkedText text={thread.body} />
          </span>
        </span>
        <Button size="xs" variant="ghost" className="shrink-0" onClick={() => restore([thread.id])}>
          <Undo2 />
          Restore
        </Button>
      </li>
    );
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-hidden">
      {selectionNotice ? <div className="min-w-0 shrink-0">{selectionNotice}</div> : null}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-x-hidden overflow-y-auto">
        <div className="min-w-0 shrink-0 overflow-hidden rounded-lg border border-border">
          {showPaths ? (
            // A batch from several files: one group per file, with a box for the whole file.
            groupByFile(active).map((group) => {
              const ids = group.threads.map((thread) => thread.id);
              return (
                <section
                  key={group.path}
                  aria-label={group.path}
                  className="min-w-0 border-b border-border-subtle last:border-b-0"
                >
                  <label className="flex min-w-0 items-center gap-2 bg-muted/40 px-3 py-1.5">
                    <Checkbox
                      aria-label={`Check the comments on ${group.path}`}
                      checked={selectionState(checked, ids)}
                      onCheckedChange={(on) => toggleMany(ids, on === true)}
                      className="shrink-0"
                    />
                    <span
                      className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground"
                      title={group.path}
                    >
                      {group.path}
                    </span>
                    <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
                      {ids.length}
                    </span>
                    {dismissal ? (
                      <Button
                        size="xs"
                        variant="ghost"
                        aria-label={`Dismiss the comments on ${group.path}`}
                        className="-my-1 shrink-0 text-muted-foreground"
                        onClick={(event) => {
                          // The button sits in the file's label: do not toggle its box.
                          event.preventDefault();
                          dismiss(ids);
                        }}
                      >
                        <X />
                        Dismiss
                      </Button>
                    ) : null}
                  </label>
                  <ul className="min-w-0 divide-y divide-border-subtle">
                    {group.threads.map((thread) => row(thread))}
                  </ul>
                </section>
              );
            })
          ) : (
            <ul className="min-w-0 divide-y divide-border-subtle">
              {active.map((thread) => row(thread))}
            </ul>
          )}
          {active.length === 0 ? (
            <p className="px-3 py-6 text-center text-sm text-muted-foreground">
              Nothing left to send.
            </p>
          ) : null}
        </div>
        {dismissedHere.length > 0 ? (
          <div className="flex min-w-0 shrink-0 flex-col gap-1.5">
            <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
              <span>
                <span className="font-mono tabular-nums">{dismissedHere.length}</span> dismissed.
              </span>
              <span>They stay on their files and are not sent.</span>
              <div className="ml-auto flex shrink-0 items-center gap-1">
                {lastDismissed.length > 0 ? (
                  <Button size="xs" variant="ghost" onClick={() => restore(lastDismissed)}>
                    <Undo2 />
                    Undo
                  </Button>
                ) : null}
                <Button
                  size="xs"
                  variant="ghost"
                  aria-expanded={showDismissed}
                  onClick={() => setShowDismissed((on) => !on)}
                >
                  {showDismissed ? "Hide" : "Show"}
                </Button>
              </div>
            </div>
            {showDismissed ? (
              <ul
                aria-label="Dismissed comments"
                className="min-w-0 shrink-0 divide-y divide-border-subtle overflow-hidden rounded-lg border border-border"
              >
                {dismissedHere.map((thread) => dismissedRow(thread))}
              </ul>
            ) : null}
          </div>
        ) : null}
      </div>
      {active.length > COMB_BATCH_MAX ? (
        <p className="shrink-0 text-xs text-muted-foreground">
          Only the first {COMB_BATCH_MAX} are sent in one batch. Send again for the rest.
        </p>
      ) : null}
      <div className="flex min-w-0 shrink-0 flex-col gap-1.5">
        <label htmlFor={noteId} className="text-xs font-medium text-muted-foreground">
          {destination ? "Follow-up instructions (optional)" : "Note for the lead (optional)"}
        </label>
        <Textarea
          id={noteId}
          value={note}
          onChange={(event) => setNote(event.target.value)}
          maxLength={COMB_NOTE_MAX}
          rows={2}
          placeholder="Context for all the comments, if any"
          className="max-h-32 min-h-14 w-full min-w-0 text-sm"
        />
        {note.length > COMB_NOTE_MAX - 200 ? (
          <p className="text-right font-mono text-xs text-muted-foreground tabular-nums">
            {note.length} of {COMB_NOTE_MAX}
          </p>
        ) : null}
      </div>
      <DialogFooter className="min-w-0 shrink-0">
        {dismissal && active.length > 0 ? (
          <Button
            variant="ghost"
            className="text-muted-foreground sm:mr-auto"
            onClick={() => dismiss(active.map((thread) => thread.id))}
          >
            <X />
            Dismiss all
          </Button>
        ) : null}
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button
          disabled={selected.length === 0 || send.isPending}
          onClick={() =>
            send.mutate(
              {
                commentIds: selected.map((thread) => thread.id),
                scopePath,
                note: batchNote(note),
                parentTaskId: destination?.id,
              },
              {
                onSuccess: (result) => {
                  onSent?.(result.sent);
                  onClose();
                },
              },
            )
          }
        >
          <Send />
          {send.isPending ? "Sending…" : `Send ${selected.length}`}
        </Button>
      </DialogFooter>
    </div>
  );
}

export function SendBatchDialog({
  drive,
  scopePath,
  threads,
  showPaths,
  dismissal,
  destination,
  onSent,
  onClose,
}: Omit<SendBatchPanelProps, "selectionNotice">) {
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent className="flex max-h-[85dvh] flex-col overflow-hidden sm:max-w-lg">
        <DialogHeader className="min-w-0 shrink-0">
          <DialogTitle>{destination ? `Send to ${destination.kind}` : "Send to swarm"}</DialogTitle>
          <DialogDescription>
            {destination
              ? `Create one follow-up in “${destination.title}” with the checked comments.`
              : "The lead gets one task with the checked comments."}{" "}
            Each comment gets a reply with the task link.
          </DialogDescription>
        </DialogHeader>
        <SendBatchPanel
          drive={drive}
          scopePath={scopePath}
          threads={threads}
          showPaths={showPaths}
          dismissal={dismissal}
          destination={destination}
          onSent={onSent}
          onClose={onClose}
        />
      </DialogContent>
    </Dialog>
  );
}
