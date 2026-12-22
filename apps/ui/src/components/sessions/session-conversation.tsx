/**
 * Sessions surface: the conversation of one session: the live timeline, a
 * "Latest" jump button, and the composer (follow-up, steering, attachments).
 * The `/sessions/:rootTaskId` page, the sessions v2 pane, and the contextual
 * session panel all render this, so they behave the same. `timeline` picks
 * the legacy task tree or the v2 turn timeline (plan D15).
 */

import { ChevronDown, Lock } from "lucide-react";
import {
  memo,
  type ReactNode,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useFeatureGate } from "@/api/hooks/use-feature-gate";
import { sessionErrorStatus, useSession, useSessionExtras } from "@/api/hooks/use-sessions";
import { useSteeringEnabled } from "@/api/hooks/use-stats";
import type { AgentTask, SessionApproval, SessionDetailResponse } from "@/api/types";
import { TurnTimeline } from "@/components/sessions-v2/pane/turn-timeline";
import { EmptyState } from "@/components/shared/empty-state";
import { TaskComposer, type TaskComposerProps } from "@/components/shared/task-composer";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useAutoScroll } from "@/hooks/use-auto-scroll";
import { CHAT_COLUMN } from "@/lib/chat-width";
import { useComposerCitations } from "@/lib/composer-citations";
import { type SessionViewer, typingLabel } from "@/lib/session-presence";
import { isReadOnlyAccess } from "@/lib/session-sharing";
import {
  anyAgentComposerTarget,
  canSteerAnyAgentTask,
  canSteerSessionTask,
  sessionComposerTarget,
} from "@/lib/task-steer";
import { cn } from "@/lib/utils";
import { CiteOutcomeSelection } from "./cite-outcome-selection";
import { ComposerReadOnlyNotice } from "./composer-dock";
import { PendingFollowUps, usePendingFollowUps } from "./pending-follow-ups";
import { SessionPaneActiveProvider } from "./session-pane-active";
import { useSessionPresenceContext } from "./session-presence";
import { SessionTimeline } from "./session-timeline";

export interface SessionConversationProps {
  rootTaskId: string;
  /** Render auto-spawned review follow-ups as full rows. */
  showInternalHandoffs?: boolean;
  /** Classes for the scrolling timeline area (padding). */
  scrollClassName?: string;
  /** Extra composer action-row buttons; see `TaskComposerProps.renderActions`. */
  renderComposerActions?: TaskComposerProps["renderActions"];
  /** `turns`: the sessions v2 turn timeline. `legacy`: the task tree of the legacy view. */
  timeline?: "legacy" | "turns";
  /**
   * The phone composer: the one-line bar with 44 px buttons (`TaskComposer
   * bar`), and classes for its dock (the safe-area inset).
   */
  composer?: { bar?: boolean; className?: string };
  /**
   * Who the composer steers. `lead` (the default): the latest live lead task,
   * as Sessions does. `any`: the newest unfinished task of any agent, for a
   * session whose tasks run on workers (a json-render app page).
   */
  steerTarget?: "lead" | "any";
  /** The steering row's source. Omitted: `"ui"`. */
  steerSource?: TaskComposerProps["steerSource"];
  /** Hands follow-ups to the caller; see `TaskComposerProps.onFollowUp`. */
  onFollowUp?: TaskComposerProps["onFollowUp"];
  /** Files the caller's follow-up takes; see `TaskComposerProps.followUpAttachments`. */
  followUpAttachments?: TaskComposerProps["followUpAttachments"];
  /** The person's words in a wrapped task prompt; see `TurnTimeline`. Turns timeline only. */
  requestText?: (task: AgentTask) => string | null;
  /** The files sent with a wrapped task prompt; see `TurnTimeline`. Turns timeline only. */
  requestFiles?: (task: AgentTask) => ReactNode;
  /** Controlled composer draft. Omit both to keep the draft in the composer. */
  value?: string;
  onValueChange?: (next: string) => void;
  /** Follow-up placeholder. Omitted: the composer's "Follow up…". */
  placeholder?: string;
  /** Follow-up route hint. Omitted: the dock's "Routes to Lead". */
  routeLabel?: string;
  /** Shown right above the composer, while the viewer can type. */
  composerNotice?: ReactNode;
  /** False when this pane stays mounted in the background: pauses polling, scroll pins, and cite listeners. */
  active?: boolean;
}

const SCROLLED_UP_FADE = {
  maskImage: "linear-gradient(to bottom, black calc(100% - 1rem), transparent)",
} as const;

const EMPTY_VIEWERS: SessionViewer[] = [];
const EMPTY_APPROVALS: SessionApproval[] = [];

export const SessionConversation = memo(function SessionConversation({
  rootTaskId,
  showInternalHandoffs = false,
  scrollClassName,
  renderComposerActions,
  timeline = "legacy",
  composer: composerLayout,
  steerTarget = "lead",
  steerSource,
  onFollowUp,
  followUpAttachments,
  requestText,
  requestFiles,
  value,
  onValueChange,
  placeholder,
  routeLabel,
  composerNotice,
  active = true,
}: SessionConversationProps) {
  // Steering (≥1.122.1). Older servers 404 `/api/tasks/:id/steer`, so the
  // composer falls back to its pre-steering chained-task behaviour.
  const steerGate = useFeatureGate("1.122.1");
  const { data: steeringEnabled = true } = useSteeringEnabled();
  const {
    data: detail,
    isLoading,
    error,
  } = useSession(rootTaskId, {
    poll: active ? "pane" : "off",
  });
  // The timeline renders after the frame that shows the click (the row, the
  // header, a skeleton) and never blocks input: React renders a deferred value
  // in slices. Each poll and the late extras reach it the same way.
  const deferred = useDeferredValue<SessionDetailResponse | null | undefined>(detail, null);
  const shown = deferred?.root.id === rootTaskId ? deferred : undefined;
  // A 403 wins over cached data, so a viewer whose share was revoked loses
  // the conversation on the next poll instead of keeping a stale copy.
  const noAccess = sessionErrorStatus(error) === 403;
  const { viewers, setTyping } = useSessionPresenceContext();
  const typing = typingLabel(viewers);
  const turns = timeline === "turns";
  const typingViewers = useMemo(() => {
    const filtered = viewers.filter((viewer) => viewer.typing);
    return filtered.length > 0 ? filtered : EMPTY_VIEWERS;
  }, [viewers]);
  const approvals = shown?.approvals?.length ? shown.approvals : EMPTY_APPROVALS;

  // Typing = the composer has focus and holds text. The steer box and the
  // follow-up dock swap under a typing user, so track both on a wrapper.
  const composer = useRef({ focused: false, hasText: false });
  const reportTyping = useCallback(() => {
    setTyping(composer.current.focused && composer.current.hasText);
  }, [setTyping]);
  const canType = !noAccess && !isReadOnlyAccess(detail?.access);
  // The composer can unmount mid-typing when access drops to read; clear the
  // flag so others never see a stuck "typing…".
  useEffect(() => {
    if (canType) return;
    composer.current = { focused: false, hasText: false };
    setTyping(false);
  }, [canType, setTyping]);

  // The whole task, not just its id: the composer needs `status`,
  // `isLeadTask`, `provider`, and `supportedSteerModes` to decide between
  // steering the running task and chaining a new one (decision 6). The live
  // lead turn wins over a newer delegated worker task.
  const anyAgent = steerTarget === "any";
  const latestLeafTask = useMemo(() => {
    if (!detail) return null;
    const target = anyAgent
      ? anyAgentComposerTarget(detail.chain, detail.root.id)
      : sessionComposerTarget(detail.chain, detail.root.id);
    return target ?? detail.root;
  }, [detail, anyAgent]);

  // Signature changes whenever the chain shape changes (new task) or any
  // existing task's status/output updates. Stable when polling returns the
  // same data, so auto-scroll doesn't fire on no-op refetches.
  const chainSignature = useMemo(
    () => shown?.chain.map((t) => `${t.id}:${t.status}:${t.lastUpdatedAt}`).join(",") ?? "",
    [shown?.chain],
  );

  // Sessions steers only the latest *lead* task (decision 6). The `any` rule
  // steers whatever unfinished task the target is.
  const canSteer =
    steerGate.supported &&
    steeringEnabled &&
    (anyAgent ? canSteerAnyAgentTask(latestLeafTask) : canSteerSessionTask(latestLeafTask));

  // Optimistic follow-ups (text only, never with `onFollowUp`): sending or failed.
  const pendingFollowUps = usePendingFollowUps(rootTaskId, shown?.chain);
  const pendingSignature = pendingFollowUps
    .map((item) => `${item.mutationId}:${item.status}`)
    .join(",");
  const canCite = canType && !onFollowUp;
  const composerRef = useRef<HTMLDivElement>(null);
  const citations = useComposerCitations(canCite ? rootTaskId : undefined);

  // The turn timeline also grows with a typing bubble and an approval line.
  const flowSignature = turns
    ? `${typingViewers.map((viewer) => viewer.id).join(",")}|${approvals.map((approval) => approval.id).join(",")}|${pendingSignature}`
    : pendingSignature;

  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  const { isFollowing, scrollToBottom, recheck, unfollow } = useAutoScroll(scrollEl, [
    chainSignature,
    flowSignature,
  ]);

  // Turns: open each session at its newest line at once. A smooth scroll from
  // the top passes the follow threshold, so the Latest strip would flash.
  // While hidden in the LRU pane cache (`display: none`), browsers reset
  // `scrollTop` to 0: save it on scroll and restore it when switching back.
  const openedAt = useRef<string | null>(null);
  const wasActive = useRef(active);
  const userScrolled = useRef(false);
  const pinned = useRef(false);
  const savedScroll = useRef<{ top: number; following: boolean }>({ top: 0, following: true });

  useEffect(() => {
    if (!scrollEl) return;
    const onScroll = () => {
      if (!active || scrollEl.clientHeight === 0) return;
      const nearBottom = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight < 100;
      if (!nearBottom) userScrolled.current = true;
      savedScroll.current = { top: scrollEl.scrollTop, following: nearBottom };
    };
    scrollEl.addEventListener("scroll", onScroll, { passive: true });
    return () => scrollEl.removeEventListener("scroll", onScroll);
  }, [scrollEl, active]);

  useLayoutEffect(() => {
    if (!active || !scrollEl) return;
    const returning = !wasActive.current;
    wasActive.current = true;
    if (turns && shown && openedAt.current !== rootTaskId) {
      openedAt.current = rootTaskId;
      userScrolled.current = false;
      scrollEl.scrollTop = scrollEl.scrollHeight;
      savedScroll.current = { top: scrollEl.scrollTop, following: true };
    } else if (returning && openedAt.current === rootTaskId && scrollEl.scrollTop === 0) {
      // Only restore if an ancestor `display: none` (e.g. New session / Group
      // tab) reset `scrollTop` to 0; normal `visibility: hidden` tab switches
      // keep `scrollTop` intact and avoid any layout read here.
      if (savedScroll.current.following) {
        scrollEl.scrollTop = scrollEl.scrollHeight;
      } else if (savedScroll.current.top > 0) {
        scrollEl.scrollTop = savedScroll.current.top;
      }
    }
    return () => {
      wasActive.current = false;
    };
  }, [active, turns, scrollEl, shown, rootTaskId]);

  // Markdown, attachments, and logs keep growing the timeline after that
  // first jump, which left it short of the end. Hold the bottom while the
  // content settles, until the person scrolls, clicks, or types in it.
  const pinFor = active && turns && shown && !userScrolled.current ? rootTaskId : null;
  useEffect(() => {
    if (!pinFor || !scrollEl?.firstElementChild) return;
    pinned.current = true;
    const release = () => {
      pinned.current = false;
      userScrolled.current = true;
    };
    const events = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
    for (const name of events) scrollEl.addEventListener(name, release, { passive: true });
    const observer = new ResizeObserver(() => {
      if (pinned.current && scrollEl.clientHeight > 0) scrollEl.scrollTop = scrollEl.scrollHeight;
    });
    observer.observe(scrollEl.firstElementChild);
    return () => {
      observer.disconnect();
      for (const name of events) scrollEl.removeEventListener(name, release);
    };
  }, [pinFor, scrollEl]);

  // A link to an older task scrolls to it: nothing may pull the view back to the end.
  const leaveBottom = useCallback(() => {
    pinned.current = false;
    userScrolled.current = true;
    unfollow();
  }, [unfollow]);

  const handleComposerValueChange = useCallback(
    (next: string) => {
      composer.current.hasText = next.trim().length > 0;
      reportTyping();
      onValueChange?.(next);
    },
    [reportTyping, onValueChange],
  );

  return (
    <SessionPaneActiveProvider active={active}>
      {/* Timeline (scrollable), wrapped in a relative container so the
          "Jump to latest" button can sit on its bottom edge, where the
          composer starts, when the user has scrolled away from the tail. */}
      <div className="relative flex-1 min-h-0">
        <div
          ref={setScrollEl}
          className={cn(
            "absolute inset-0 overflow-auto px-6 py-6",
            // Turns: while scrolled up, the "Latest" pill gets its own strip
            // above the composer, so it never covers a message or the typing
            // bubble (SPEC R10.4).
            turns && !isFollowing && "bottom-11",
            scrollClassName,
          )}
          // The cut above the strip fades instead of slicing a message.
          style={turns && !isFollowing ? SCROLLED_UP_FADE : undefined}
        >
          {isLoading || (detail && !shown && !noAccess) ? (
            <div className={cn("flex flex-col gap-3", CHAT_COLUMN)}>
              <Skeleton className="h-20 w-full" />
              <Skeleton className="h-16 w-full" />
              <Skeleton className="h-16 w-full" />
            </div>
          ) : noAccess ? (
            <SessionNoAccess />
          ) : shown ? (
            turns ? (
              <TurnTimeline
                rootTaskId={rootTaskId}
                chain={shown.chain}
                approvals={approvals}
                showHandoffs={showInternalHandoffs}
                typing={typingViewers}
                onLayoutChange={recheck}
                onJump={leaveBottom}
                requestText={requestText}
                requestFiles={requestFiles}
              />
            ) : (
              <SessionTimeline
                rootTaskId={rootTaskId}
                chain={shown.chain}
                showInternalHandoffs={showInternalHandoffs}
              />
            )
          ) : (
            <p className="text-xs text-muted-foreground">
              Couldn't load this session. It may have been deleted, or the API server is offline.
            </p>
          )}
          {/* After the timeline: its effects run first, so a transcript is asked for before these. */}
          {shown?.extrasOmitted ? <SessionExtras rootTaskId={rootTaskId} /> : null}
          {noAccess ? null : (
            <PendingFollowUps
              rootTaskId={rootTaskId}
              items={pendingFollowUps}
              draftKey={`session:${rootTaskId}`}
            />
          )}
        </div>
        {active && canCite && scrollEl ? (
          <CiteOutcomeSelection
            key={rootTaskId}
            timeline={scrollEl}
            composerRef={composerRef}
            onCite={citations.add}
          />
        ) : null}

        {/* "Back to bottom", only when the user has scrolled up. Legacy: on
            the composer's top edge (half over the log's bottom padding).
            Turns: in the strip the timeline frees, 10 px above the composer
            box (the dock's 8 px top padding plus 2 px). */}
        {!isFollowing ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={scrollToBottom}
            className={cn(
              "absolute left-1/2 z-10 h-8 -translate-x-1/2 rounded-full px-3 shadow-sm bg-card",
              // A touch screen: a 44 px tap area around the 32 px pill (UX review R9).
              "pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-1.5",
              turns ? "bottom-0.5" : "bottom-0 translate-y-1/2",
            )}
            aria-label="Jump to latest"
          >
            <ChevronDown className="h-3.5 w-3.5" />
            <span className="text-xs">Latest</span>
          </Button>
        ) : null}
      </div>

      {turns ? (
        // The typing bubble in the timeline is decoration. Its words go here.
        <p aria-live="polite" className="sr-only">
          {typing ?? ""}
        </p>
      ) : typing ? (
        <p
          aria-live="polite"
          className={cn("shrink-0 px-6 pt-2 text-xs text-muted-foreground", CHAT_COLUMN)}
        >
          {typing}
        </p>
      ) : null}

      {canType ? composerNotice : null}
      {/* Composer dock pinned to bottom. A read-only share gets a notice
          instead; a missing `access` (older servers) keeps the composer. */}
      {noAccess ? null : isReadOnlyAccess(detail?.access) ? (
        <ComposerReadOnlyNotice
          message={`View only. Shared by ${detail?.owner?.name ?? "the owner"}.`}
        />
      ) : (
        <div
          ref={composerRef}
          className="contents"
          onFocus={() => {
            composer.current.focused = true;
            reportTyping();
          }}
          onBlur={(event) => {
            if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
            composer.current.focused = false;
            reportTyping();
          }}
        >
          <TaskComposer
            rootTaskId={rootTaskId}
            targetTask={latestLeafTask}
            canSteer={canSteer}
            showTarget
            renderActions={renderComposerActions}
            bar={composerLayout?.bar}
            className={composerLayout?.className}
            steerSource={steerSource}
            onFollowUp={onFollowUp}
            followUpAttachments={followUpAttachments}
            placeholder={placeholder}
            routeLabel={routeLabel}
            value={value}
            citations={canCite ? citations : undefined}
            // Uncontrolled: the draft persists per session (`lib/composer-drafts.ts`).
            // `PendingFollowUps` writes Edit's text back under the same key.
            draftKey={`session:${rootTaskId}`}
            onValueChange={handleComposerValueChange}
          />
        </div>
      )}
    </SessionPaneActiveProvider>
  );
});

/** Fills the session's files, citations, UI specs and steering messages in, after its text shows. */
function SessionExtras({ rootTaskId }: { rootTaskId: string }) {
  useSessionExtras(rootTaskId);
  return null;
}

/** A session that exists but was not shared with this viewer (HTTP 403). */
export function SessionNoAccess() {
  return (
    <EmptyState
      icon={Lock}
      title="You don't have access"
      description="Ask the owner to share it."
    />
  );
}
