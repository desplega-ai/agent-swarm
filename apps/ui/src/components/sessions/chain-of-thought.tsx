/**
 * Chain-of-thought indicator: one agent turn's activity inline in the
 * Sessions timeline, rendered by the shared <Transcript> (work only, no
 * prose: the turn's answer is its own row in the timeline).
 *
 * Merges three sources into one chronological list:
 *   - the canonical `AgentLog[]` activity stream via `useTask(id)`,
 *   - the main agent's tool calls and reasoning, parsed from the session
 *     transcript (`useTaskSessionLogs`). Sub-agent steps stay in the detail
 *     sheet's transcript,
 *   - steering messages (≥1.122.1), rendered as a distinct user-injected line.
 *
 * Visible states:
 *   - active (`pending` / `offered` / `in_progress`): always rendered, the
 *     newest step shimmers. Only an `in_progress` task polls (4 s activity,
 *     5 s transcript and steering) so new steps flow in live. A queued task
 *     reads once and waits for the caller's session poll to flip it live; a
 *     caller that passes no task row gets its row polled instead.
 *   - terminal (`completed` / `failed` / `cancelled` / `superseded`): one
 *     "Worked for 3m 12s" line, collapsed by default, that expands on click.
 *
 * Transcript fetches run only once an agent started the task, or for
 * expanded history.
 * Steering history loads even when folded, so messages remain visible.
 * A caller that passes its task row skips the task fetch until expansion.
 * Finished tasks do not poll their steering history.
 */

import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useFeatureGate } from "@/api/hooks/use-feature-gate";
import { useSteeringEnabled } from "@/api/hooks/use-stats";
import { useTask, useTaskSessionLogs, useTaskSteeringMessages } from "@/api/hooks/use-tasks";
import type { AgentTask, AgentTaskStatus } from "@/api/types";
import { RelativeTime } from "@/components/shared/relative-time";
import { resumeLabel, Transcript } from "@/components/shared/transcript/transcript";
import {
  buildTranscriptRows,
  workedForLabel,
  workedForTotalLabel,
} from "@/components/shared/transcript/transcript-rows";
import { formatRelative } from "@/lib/relative-time";
import { parseSessionLogs } from "@/logs-parser";
import { useSessionPaneActive } from "./session-pane-active";

const ACTIVE_STATUSES = new Set<AgentTaskStatus>([
  "pending",
  "offered",
  "backlog",
  "unassigned",
  "draft",
  "in_progress",
  "paused",
  "reviewing",
]);

/**
 * The live line of an active task that is not running yet. Lifecycle rows
 * ("Created", "Offered") alone never replace it, so a fresh task always says
 * where it stands.
 */
function waitingLabelFor(status: AgentTaskStatus): string {
  switch (status) {
    case "paused":
      return "Paused";
    case "reviewing":
      return "In review";
    case "draft":
      return "Draft. Not queued yet";
    default:
      return "Queued. Waiting for an agent to pick this up…";
  }
}

export interface ChainOfThoughtProps {
  taskId: string;
  status: AgentTaskStatus;
  /** The task row the caller already has (a session chain row): it labels a closed fold. */
  task?: AgentTask;
  /**
   * The earlier tries of the same answer, oldest first: a deploy or a crash
   * cut each one, and the server resumed the work in the next. The fold
   * counts every try, and open, shows each try's activity over a line that
   * says why the next one started.
   */
  earlier?: AgentTask[];
  /** Extra step(s) shown at the top of the open fold (e.g. resolved deferrals). */
  before?: ReactNode;
  /** Rendered inside another task's fold: no fold of its own, every row shown. */
  embedded?: boolean;
  className?: string;
}

export function ChainOfThought({
  taskId,
  status,
  task: known,
  earlier = [],
  before,
  embedded = false,
  className,
}: ChainOfThoughtProps) {
  const paneActive = useSessionPaneActive();
  const isActive = ACTIVE_STATUSES.has(status);
  const [expanded, setExpanded] = useState(embedded);
  // The enabled id depends on the caller's status only: a closed fold over a
  // known row needs no task fetch, and hidden kept-alive panes pause polling.
  const taskQueryEnabled = paneActive && !(known && !isActive && !expanded);
  const { data: fetched, refetch: refetchTask } = useTask(taskId, {
    enabled: taskQueryEnabled,
    // Only a working task polls. A queued one with no caller row polls its
    // own row to notice the start; with a row, the session poll does that.
    refetchInterval: (query) =>
      !paneActive || !isActive
        ? false
        : status === "in_progress" ||
            query.state.data?.status === "in_progress" ||
            (isActive && !known)
          ? 4000
          : false,
  });
  // A disabled observer (collapsed terminal fold or hidden pane) or a stale
  // active snapshot after the caller reports a terminal status must not
  // override `known` metadata (such as `finishedAt`). `fetched?.logs` is read
  // separately below so live-watched activity stays visible after completion.
  const freshFetched =
    fetched && taskQueryEnabled && (isActive || !ACTIVE_STATUSES.has(fetched.status))
      ? fetched
      : undefined;
  const task = known ? (freshFetched ?? known) : fetched;
  // Either source may be the fresher one while active: the caller's session
  // poll or an enabled task poll. A terminal caller status is never live.
  const isLive = isActive && (status === "in_progress" || freshFetched?.status === "in_progress");

  // Same gate as everywhere else. Both hooks are react-query-cached globals
  // (`/health` version + `/stats`), so calling them per timeline row costs one
  // shared subscription rather than one request each. When `GET /api/sessions/:id`
  // already batched steering history for a terminal task, skip the per-task GET
  // and prefer the batched list over any stale disabled query cache.
  const steerGate = useFeatureGate("1.122.1");
  const { data: steeringEnabled = true } = useSteeringEnabled();
  const knownSteering = known?.steeringMessages;
  const skipSteeringFetch = !isActive && knownSteering !== undefined;
  const { data: fetchedSteering, refetch: refetchSteering } = useTaskSteeringMessages(taskId, {
    enabled: paneActive && steerGate.supported && steeringEnabled && !skipSteeringFetch,
    refetchInterval: paneActive && isLive ? 5000 : false,
    staleTime: !isActive ? Number.POSITIVE_INFINITY : undefined,
  });
  const steeringMessages = skipSteeringFetch ? knownSteering : (fetchedSteering ?? knownSteering);
  const wasLive = useRef(isLive);
  useEffect(() => {
    if (!paneActive) return;
    // A queued row read once is stale when the session poll says it started.
    if (!wasLive.current && isLive) void refetchTask();
    // Read the final acknowledgement once the task stops working and polling
    // (only when the server did not already batch terminal steering history).
    if (
      wasLive.current &&
      !isLive &&
      steerGate.supported &&
      steeringEnabled &&
      !skipSteeringFetch
    ) {
      void refetchSteering();
    }
    wasLive.current = isLive;
  }, [
    paneActive,
    isLive,
    steerGate.supported,
    steeringEnabled,
    skipSteeringFetch,
    refetchSteering,
    refetchTask,
  ]);
  // Shares the detail sheet's query key, so opening the sheet reuses it. A
  // disabled query still returns the cached transcript, so a turn watched
  // live keeps its steps once it ends. A queued task has no transcript yet:
  // it loads once an agent accepted the task (a paused one keeps its steps).
  const started = isLive || !!task?.acceptedAt;
  const { data: sessionLogs } = useTaskSessionLogs(taskId, {
    enabled: paneActive && ((isActive && started) || expanded),
    refetchInterval: paneActive && isLive ? 5000 : false,
  });
  const rows = useMemo(
    () =>
      buildTranscriptRows({
        messages: parseSessionLogs(sessionLogs ?? []),
        logs: fetched?.logs,
        steering: steeringMessages,
        withMessages: false,
      }),
    [sessionLogs, fetched?.logs, steeringMessages],
  );

  if (!isActive && !task) return null;

  // The polled row is fresher than the caller's (a session poll) while active:
  // a queued task flips to "Working for…" as soon as an agent starts it.
  const liveStatus = isActive && freshFetched ? freshFetched.status : status;
  const workingSince =
    liveStatus === "in_progress" && task ? (task.acceptedAt ?? task.createdAt) : undefined;

  return (
    <Transcript
      className={className}
      rows={rows}
      running={isActive}
      workingSince={workingSince}
      // A working task shows "Working for …" instead (`workingSince`).
      waitingLabel={
        liveStatus === "in_progress"
          ? workingSince
            ? undefined
            : "Thinking…"
          : waitingLabelFor(liveStatus)
      }
      fold={
        task && !embedded
          ? {
              label:
                earlier.length > 0
                  ? workedForTotalLabel([...earlier, task])
                  : workedForLabel(task.acceptedAt ?? task.createdAt, task.finishedAt),
              open: expanded,
              onOpenChange: setExpanded,
            }
          : null
      }
      earlier={
        before || (task && earlier.length > 0) ? (
          <>
            {before}
            {task && earlier.length > 0 ? <EarlierTries tries={earlier} last={task} /> : null}
          </>
        ) : undefined
      }
    />
  );
}

/**
 * The earlier tries of an answer, each its own activity, then a line that
 * says why the next try started ("Resumed after a shutdown · 4m ago").
 */
function EarlierTries({ tries, last }: { tries: AgentTask[]; last: AgentTask }) {
  return (
    <>
      {tries.map((attempt, index) => {
        const next = tries[index + 1] ?? last;
        return (
          <div key={attempt.id} className="flex min-w-0 flex-col gap-3">
            <ChainOfThought taskId={attempt.id} status={attempt.status} task={attempt} embedded />
            <ResumeRule next={next} />
          </div>
        );
      })}
    </>
  );
}

/** A rule between two tries: why the later one started, and when. */
function ResumeRule({ next }: { next: AgentTask }) {
  return (
    <div className="flex min-w-0 items-center gap-2 font-mono text-meta tracking-wider text-muted-foreground uppercase">
      <span aria-hidden className="h-px flex-1 bg-border" />
      <span className="truncate">{resumeLabel(next.tags)}</span>
      <span aria-hidden>·</span>
      <RelativeTime at={next.createdAt} focusable={false} className="shrink-0 whitespace-nowrap">
        {formatRelative(next.createdAt)}
      </RelativeTime>
      <span aria-hidden className="h-px flex-1 bg-border" />
    </div>
  );
}
