import {
  CircleCheck,
  CircleDot,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  ListChecks,
  type LucideIcon,
} from "lucide-react";
import type { VcsLinkState } from "../api/types";
import type { EventWait } from "./session-turns";
import { cn } from "./utils";

/**
 * The marks that carry a git glyph, shared by link chips and the session
 * deferral line so one PR state reads the same everywhere. Lifecycle statuses
 * (task, run, approval) draw `TaskStatusIcon`; a wait on anything but a PR's
 * CI or merge keeps that icon's `waiting` ring (chips) or the clock and live
 * dot (deferral line).
 */
export interface StateLook {
  icon: LucideIcon;
  tone: string;
  label: string;
}

/** Live work, a running CI or a wait still open: the live color, pulsing. */
const LIVE_TONE = "text-status-active-strong motion-safe:animate-pulse";

/** A merge, done (merged PR) or awaited (a deferral waiting for one). */
const MERGE_ICON = GitMerge;

/** A PR/MR or issue state on a VCS chip. */
export const VCS_STATE_LOOKS: Record<
  "pull" | "issue",
  Partial<Record<VcsLinkState["state"], StateLook>>
> = {
  pull: {
    open: { icon: GitPullRequest, tone: "text-status-success-strong", label: "Open" },
    draft: { icon: GitPullRequestDraft, tone: "text-status-neutral-strong", label: "Draft" },
    merged: { icon: MERGE_ICON, tone: "text-status-paused-strong", label: "Merged" },
    closed: { icon: GitPullRequestClosed, tone: "text-status-error-strong", label: "Closed" },
  },
  issue: {
    open: { icon: CircleDot, tone: "text-status-success-strong", label: "Open issue" },
    closed: { icon: CircleCheck, tone: "text-status-paused-strong", label: "Closed issue" },
  },
};

/** The CI dot next to a VCS chip's state; running CI pulses like a live wait. */
export const VCS_CI_LOOKS: Partial<Record<VcsLinkState["ci"], { tone: string; label: string }>> = {
  pending: { tone: "bg-status-active-solid motion-safe:animate-pulse", label: "CI running" },
  pass: { tone: "bg-status-success-solid", label: "CI passed" },
  fail: { tone: "bg-status-error-strong", label: "CI failed" },
};

/** A deferral waiting on a PR: its checks (CI) or its merge, the merge glyph shared with merged PRs. */
export const WAIT_LOOKS: Record<EventWait["kind"], StateLook> = {
  checks: { icon: ListChecks, tone: LIVE_TONE, label: "Waiting on CI" },
  merged: { icon: MERGE_ICON, tone: LIVE_TONE, label: "Waiting for merge" },
};

/**
 * How a PR wait's mark is drawn: `live` while it is open (deferral line),
 * `deferred` on a chip, which cannot tell whether it resumed (the `waiting`
 * ring's color), `resolved` muted once it resumed.
 */
export type WaitPhase = "live" | "deferred" | "resolved";

const WAIT_PHASE_TONE: Record<WaitPhase, (look: StateLook) => string | undefined> = {
  live: (look) => look.tone,
  deferred: () => "text-status-pending-strong",
  resolved: () => undefined,
};

/** A PR wait's mark: checks for CI, the merge glyph for a merge. */
export function WaitMark({
  kind,
  phase,
  label,
  className,
}: {
  kind: EventWait["kind"];
  phase: WaitPhase;
  /** Accessible name. Omit when the wait is written next to the mark. */
  label?: string;
  className?: string;
}) {
  const look = WAIT_LOOKS[kind];
  const Icon = look.icon;
  return (
    <Icon
      role={label ? "img" : undefined}
      aria-hidden={label ? undefined : true}
      aria-label={label}
      data-slot="wait-event-icon"
      data-kind={kind}
      data-phase={phase}
      className={cn("size-3.5 shrink-0", WAIT_PHASE_TONE[phase](look), className)}
    />
  );
}
