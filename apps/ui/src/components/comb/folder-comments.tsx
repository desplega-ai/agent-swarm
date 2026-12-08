import { CheckCheck, Send, Undo2, X } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { isAccessDenied, useBulkResolve, useFolderThreads } from "@/api/hooks/use-agent-fs";
import { SwarmMarkedText } from "@/components/comb/comment-thread";
import { useAuthorLabel } from "@/components/comb/use-author-label";
import { useCombServiceUserId } from "@/components/comb/use-comb-service-user";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DialogFooter } from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { CommentListEntry } from "@/lib/agent-fs/types";
import { eligibleForBatch } from "@/lib/comb/batch";
import {
  AGE_FILTERS,
  type AgeFilter,
  bulkSummary,
  matchesAge,
  selectionState,
  setAll,
} from "@/lib/comb/bulk";
import { commentCombPath, lineRangeLabel } from "@/lib/comb/comments";
import { isSentToSwarm } from "@/lib/comb/markers";
import { combPath } from "@/lib/comb/paths";
import type { ThreadSwarmState } from "@/lib/comb/thread-status";
import { SwarmStateTag } from "./swarm-state";
import { useThreadSwarmStates } from "./use-thread-swarm-states";

type Drive = { orgId: string; driveId: string };
type ScopeFilter = "all" | "folder";

interface UndoBatch {
  key: number;
  ids: string[];
  label: string;
}

const NO_THREADS: CommentListEntry[] = [];
const ROLE_NEEDED = "Resolving needs the editor role in this drive.";

export interface OpenCommentsPanelProps {
  drive: Drive;
  /** Current subfolder path (e.g. "/docs/") when browsing inside a subfolder. */
  folderPath?: string;
  threads: CommentListEntry[];
  truncated?: boolean;
  selected: ReadonlySet<string>;
  onSelectedChange: (updater: (current: Set<string>) => Set<string>) => void;
  /** Handoff checked sendable comments to the modal's Send to swarm tab. */
  onSendSelected: (threads: CommentListEntry[], scopePath: string) => void;
  /** A file or comment link was clicked: close the modal. */
  onNavigate: () => void;
  onClose: () => void;
}

/**
 * The "Open comments" tab inside the drive-wide Comments modal: open threads
 * grouped by file, each with its swarm state (Processing or Sent). Check
 * comments (one, a file's, or all shown) to send them to the swarm or resolve
 * them in bulk with Undo. The age filter narrows the list to old comments, and
 * subfolders offer a scope switch between all files and the current folder.
 */
export function OpenCommentsPanel({
  drive,
  folderPath,
  threads,
  truncated = false,
  selected,
  onSelectedChange,
  onSendSelected,
  onNavigate,
  onClose,
}: OpenCommentsPanelProps) {
  const hasSubfolder = Boolean(folderPath && folderPath !== "/");
  const [scope, setScope] = useState<ScopeFilter>("all");
  const inFolderScope = hasSubfolder && scope === "folder" && Boolean(folderPath);
  const activeScopePath = inFolderScope && folderPath ? folderPath : "/";
  // Query the selected subfolder prefix directly so a capped drive-wide list
  // never hides older comments inside that subfolder.
  const folderQuery = useFolderThreads(
    { orgId: drive.orgId, driveId: drive.driveId, path: folderPath ?? "/" },
    inFolderScope,
  );
  const scopedThreads = inFolderScope ? (folderQuery.data?.threads ?? NO_THREADS) : threads;
  const scopedTruncated = inFolderScope ? (folderQuery.data?.truncated ?? false) : truncated;
  const loadingScope = inFolderScope && folderQuery.isPending;

  const authorLabel = useAuthorLabel(drive);
  const serviceUserId = useCombServiceUserId();
  const states = useThreadSwarmStates(scopedThreads);
  const bulk = useBulkResolve(drive);
  const [age, setAge] = useState<AgeFilter>("any");
  // agent-fs refused a resolve (no editor role): Resolve stays off for this modal open.
  const [denied, setDenied] = useState(false);
  // Keep Undo reachable inside the modal (the Radix overlay blocks clicks on outside toasts).
  const batchSeq = useRef(0);
  const undoneBatches = useRef(new Set<number>());
  const [undoBatch, setUndoBatch] = useState<UndoBatch | null>(null);

  // The age filter reads the clock once per list change, not on every render.
  const shown = useMemo(() => {
    const now = Date.now();
    return scopedThreads.filter((thread) => matchesAge(thread, age, now));
  }, [scopedThreads, age]);
  const shownIds = useMemo(() => shown.map((thread) => thread.id), [shown]);

  const groups = useMemo(() => {
    const byPath = new Map<string, CommentListEntry[]>();
    for (const thread of shown) {
      const path = commentCombPath(thread.path);
      byPath.set(path, [...(byPath.get(path) ?? []), thread]);
    }
    return [...byPath].sort(([a], [b]) => a.localeCompare(b));
  }, [shown]);

  const picked = shown.filter((thread) => selected.has(thread.id));
  const sendable = eligibleForBatch(picked, serviceUserId);
  const busy = bulk.progress !== null;

  const reopenBatch = async (ids: string[], key: number) => {
    if (undoneBatches.current.has(key)) return;
    undoneBatches.current.add(key);
    setUndoBatch((current) => (current?.key === key ? null : current));
    const undo = await bulk.run(ids, false);
    const text = bulkSummary("Reopened", undo.done.length, undo.failed.length);
    if (undo.failed.length > 0) toast.warning(text);
    else toast.success(text);
  };

  const resolve = async (ids: string[]) => {
    const { done, failed, skipped } = await bulk.run(ids, true);
    // What did not resolve stays checked, so the person can try again.
    onSelectedChange(() => new Set([...failed.map((entry) => entry.item), ...skipped]));
    if (failed.some((entry) => isAccessDenied(entry.error))) {
      setDenied(true);
      toast.error(
        done.length > 0
          ? bulkSummary("Resolved", done.length, ids.length - done.length)
          : "Could not resolve the comments",
        {
          description: ROLE_NEEDED,
        },
      );
      return;
    }
    const summary = bulkSummary("Resolved", done.length, failed.length);
    const firstError = failed[0]?.error;
    const description = firstError instanceof Error ? firstError.message : undefined;
    if (done.length === 0) {
      toast.error(summary, { description });
      return;
    }
    const key = ++batchSeq.current;
    setUndoBatch({ key, ids: done, label: summary });
    const show = failed.length > 0 ? toast.warning : toast.success;
    show(summary, {
      description,
      // Long enough to reach Undo after a big batch once the modal closes.
      duration: 10_000,
      action: {
        label: "Undo",
        onClick: () => void reopenBatch(done, key),
      },
    });
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-hidden">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-border">
        <header className="flex min-h-11 min-w-0 shrink-0 flex-wrap items-center gap-2 border-b border-border-subtle bg-muted/30 px-3 py-1.5">
          <Checkbox
            aria-label="Select all shown comments"
            checked={selectionState(selected, shownIds)}
            disabled={busy || shown.length === 0}
            onCheckedChange={(on) =>
              onSelectedChange((current) => setAll(current, shownIds, on === true))
            }
            className="shrink-0"
          />
          {/* One stable live region: it announces the start of a run (the toast announces the end). */}
          <p className="sr-only" aria-live="polite">
            {bulk.progress ? `Working on ${bulk.progress.total} comments` : ""}
          </p>
          {bulk.progress ? (
            <p className="flex min-w-0 flex-1 items-center gap-2 text-sm text-muted-foreground">
              <Spinner className="size-4 shrink-0" />
              Working on {bulk.progress.finished} of {bulk.progress.total}
            </p>
          ) : picked.length > 0 ? (
            <>
              <span className="min-w-0 flex-1 text-xs font-medium">
                <span className="font-mono tabular-nums">{picked.length}</span> selected
              </span>
              <div className="flex shrink-0 items-center gap-1.5">
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      size="sm"
                      variant="outline"
                      aria-label="Send selected to swarm"
                      aria-disabled={sendable.length === 0}
                      className="aria-disabled:opacity-50"
                      onClick={() =>
                        sendable.length > 0 ? onSendSelected(sendable, activeScopePath) : undefined
                      }
                    >
                      <Send />
                      <span className="hidden sm:inline">Send to swarm</span>
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>
                    {sendable.length > 0
                      ? "Review and send the checked comments as one task"
                      : "The checked comments were already sent"}
                  </TooltipContent>
                </Tooltip>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      size="sm"
                      aria-disabled={denied}
                      className="aria-disabled:opacity-50"
                      onClick={() =>
                        denied ? undefined : void resolve(picked.map((thread) => thread.id))
                      }
                    >
                      <CheckCheck />
                      Resolve
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>
                    {denied ? ROLE_NEEDED : "Resolve the checked comments (Undo reopens them)"}
                  </TooltipContent>
                </Tooltip>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label="Clear selection"
                  onClick={() => onSelectedChange(() => new Set())}
                >
                  <X />
                </Button>
              </div>
            </>
          ) : (
            <>
              <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                {loadingScope ? (
                  "Loading…"
                ) : shown.length === scopedThreads.length ? (
                  <>
                    <span className="font-mono tabular-nums">{scopedThreads.length}</span> open
                  </>
                ) : (
                  <>
                    <span className="font-mono tabular-nums">{shown.length}</span> of{" "}
                    <span className="font-mono tabular-nums">{scopedThreads.length}</span> open
                  </>
                )}
              </span>
              <div className="flex shrink-0 items-center gap-1.5">
                {hasSubfolder ? (
                  <Select
                    value={scope}
                    onValueChange={(value) => {
                      setScope(value as ScopeFilter);
                      onSelectedChange(() => new Set());
                    }}
                  >
                    <SelectTrigger size="sm" aria-label="Comment scope" className="text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent align="end">
                      <SelectItem value="all">All files</SelectItem>
                      <SelectItem value="folder">This folder</SelectItem>
                    </SelectContent>
                  </Select>
                ) : null}
                <Select
                  value={age}
                  onValueChange={(value) => {
                    // A new filter starts a new selection: no hidden comment stays checked.
                    setAge(value as AgeFilter);
                    onSelectedChange(() => new Set());
                  }}
                >
                  <SelectTrigger size="sm" aria-label="Comment age" className="text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent align="end">
                    {AGE_FILTERS.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </>
          )}
        </header>
        <div className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto">
          {scopedTruncated ? (
            <p className="px-3 pt-2 text-xs text-muted-foreground">
              Showing the newest {scopedThreads.length.toLocaleString()} comments.
            </p>
          ) : null}
          {loadingScope ? (
            <div className="flex items-center justify-center gap-2 px-3 py-8 text-sm text-muted-foreground">
              <Spinner className="size-4" />
              Loading folder comments…
            </div>
          ) : inFolderScope && folderQuery.error ? (
            <p className="px-3 py-8 text-center text-sm text-status-error-strong">
              Could not load folder comments.
            </p>
          ) : scopedThreads.length === 0 ? (
            <p className="px-3 py-8 text-center text-sm text-muted-foreground">
              {inFolderScope
                ? "No open comments in this folder."
                : "No open comments across this drive."}
            </p>
          ) : shown.length === 0 ? (
            <p className="px-3 py-8 text-center text-sm text-muted-foreground">
              No open comments {AGE_FILTERS.find((item) => item.value === age)?.label.toLowerCase()}
              .
            </p>
          ) : null}
          {groups.map(([path, fileThreads]) => {
            const ids = fileThreads.map((thread) => thread.id);
            const displayPath =
              activeScopePath !== "/" && path.startsWith(activeScopePath)
                ? path.slice(activeScopePath.length) || path
                : path;
            return (
              <section
                key={path}
                aria-label={path}
                className="min-w-0 border-b border-border-subtle px-3 py-2 last:border-b-0"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <Checkbox
                    aria-label={`Select the comments on ${displayPath}`}
                    checked={selectionState(selected, ids)}
                    disabled={busy}
                    onCheckedChange={(on) =>
                      onSelectedChange((current) => setAll(current, ids, on === true))
                    }
                    className="shrink-0"
                  />
                  <Link
                    to={combPath({ ...drive, path })}
                    onClick={onNavigate}
                    title={path}
                    className="min-w-0 flex-1 truncate rounded-sm font-mono text-xs text-muted-foreground underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring/60"
                  >
                    {displayPath}
                  </Link>
                  <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
                    {ids.length}
                  </span>
                </div>
                <ul className="mt-1 flex min-w-0 flex-col">
                  {fileThreads.map((thread) => {
                    const author = thread.authorDisplayName || authorLabel(thread.author);
                    const line = lineRangeLabel(thread.lineStart, thread.lineEnd);
                    return (
                      <li key={thread.id} className="flex min-w-0 items-center gap-2">
                        <Checkbox
                          aria-label={`Select the comment by ${author}`}
                          checked={selected.has(thread.id)}
                          disabled={busy}
                          onCheckedChange={(on) =>
                            onSelectedChange((current) => setAll(current, [thread.id], on === true))
                          }
                          className="shrink-0"
                        />
                        <Link
                          to={`${combPath({ ...drive, path })}?comment=${encodeURIComponent(thread.id)}`}
                          onClick={onNavigate}
                          className="hover-linger flex min-w-0 flex-1 items-baseline gap-2 rounded-md px-1.5 py-1 text-sm outline-none transition-colors hover:bg-accent/50 focus-visible:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60"
                        >
                          <span className="max-w-[35%] shrink-0 truncate text-xs font-medium">
                            {author}
                          </span>
                          {line ? (
                            <span className="shrink-0 font-mono text-meta text-muted-foreground">
                              {line}
                            </span>
                          ) : null}
                          <span className="min-w-0 flex-1 truncate">
                            <SwarmMarkedText text={thread.body} />
                          </span>
                          <FolderThreadState
                            state={states.get(thread.id)}
                            sent={isSentToSwarm(thread, serviceUserId)}
                          />
                        </Link>
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })}
        </div>
      </div>
      {undoBatch ? (
        <output className="flex min-w-0 shrink-0 items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-1.5 text-xs">
          <span className="min-w-0 flex-1 truncate">{undoBatch.label}</span>
          <Button
            size="xs"
            variant="outline"
            disabled={busy}
            onClick={() => void reopenBatch(undoBatch.ids, undoBatch.key)}
          >
            <Undo2 />
            Undo
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="Dismiss undo notice"
            onClick={() => setUndoBatch(null)}
          >
            <X />
          </Button>
        </output>
      ) : null}
      <DialogFooter className="min-w-0 shrink-0">
        <Button variant="ghost" onClick={onClose}>
          Close
        </Button>
      </DialogFooter>
    </div>
  );
}

/** "Processing", else "Sent" for a thread the swarm got (and answered or finished). */
function FolderThreadState({
  state,
  sent,
}: {
  state: ThreadSwarmState | undefined;
  sent: boolean;
}) {
  if (state?.kind === "processing") return <SwarmStateTag state={state} />;
  if (!sent) return null;
  return <span className="shrink-0 text-xs text-muted-foreground">Sent</span>;
}
