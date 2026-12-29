/**
 * Steering: the single free-text composer that reaches an already-running
 * task. Shared by the task-detail page and the sessions surface so the two
 * can't drift; both render the same `ComposerDock` with a Queue/Interrupt
 * segmented control wired into its action row.
 *
 * Decision 14: mode is always explicit, **Queue is preselected**. There is no
 * server-side auto-detection.
 *
 * Decision 16: mode support is advertised before the user picks. The
 * available modes come from the task's derived `supportedSteerModes`
 * (server-side `PROVIDER_STEER_CAPABILITIES`):
 *   - `["steer","queue"]` → both segments live (pi / claude-managed)
 *   - `["queue"]`         → Interrupt disabled with a reason (claude / devin / opencode)
 *   - `[]`                → no toggle at all; the send action is labelled for
 *                           what actually happens: a follow-up task (codex)
 *
 * Files are opt-in: a caller that passes `attachments` and
 * `onAttachmentsChange` gets the dock's picker, paste and drop. A send
 * uploads them to the steered task first, then steers with their ids. It is
 * all or nothing: if one upload fails, nothing is sent, the files already
 * uploaded are deleted (best effort), and the text and files stay in the box.
 *
 * The send itself is `useSteerSend`. A caller that can swap this box out
 * mid-send (`TaskComposer`) owns it and passes it as `send`, so the upload,
 * the lock and the clear on success outlive this component.
 *
 * The draft can be **controlled** (`value` + `onValueChange`). Callers that
 * swap this component in and out (`TaskComposer` flips between the follow-up
 * dock and this one as the target task's status changes) must use the
 * controlled form, otherwise the internal draft dies with the unmount and the
 * user loses whatever they had typed.
 *
 * A message the harness cannot take becomes a follow-up task ("promoted"). Its
 * toast has an Open action that goes to that task.
 */

import { useMutation } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { deleteTaskAttachment } from "@/api/fs";
import { type SteerTaskInput, useSteerTask } from "@/api/hooks/use-tasks";
import type { AgentTaskStatus, SteeringSource, SteerMode, SteerResult } from "@/api/types";
import { uploadComposeAttachments } from "@/components/sessions/compose-attachment-upload";
import { ComposerDock } from "@/components/sessions/composer-dock";
import { useCurrentUser } from "@/contexts/current-user-context";
import { type ComposerCitations, messageWithCitations } from "@/lib/composer-citations";
import type { ComposerPeople } from "@/lib/composer-people";
import { useCan } from "@/lib/use-can";
import { SteerModeToggle } from "./steer-mode-toggle";

export interface SteerComposerProps {
  /** The running task to steer. */
  taskId: string;
  /** Derived server-side. `undefined` (older payload) is treated as queue-only. */
  supportedSteerModes?: SteerMode[];
  /** Harness name, used to name the constraint in copy (e.g. "claude"). */
  providerLabel?: string;
  /**
   * Status of the target task. Pre-start tasks (`pending` / `unassigned` /
   * `offered`) accept steering (the message queues and is delivered when the
   * session begins), but there is no running turn to interrupt, so the server
   * degrades `steer` → `queue`. We say so up front instead of letting the user
   * pick a mode that silently won't happen.
   */
  taskStatus?: AgentTaskStatus;
  /** Controlled draft. Omit both to keep the draft internal. */
  value?: string;
  onValueChange?: (next: string) => void;
  citations?: ComposerCitations;
  /** The people the message names; see `ComposerDock`. */
  people?: ComposerPeople;
  placeholder?: string;
  autoFocus?: boolean;
  /** Span the full available width (task-detail dock). Sessions chat omits it
   * and keeps the centered chat column. */
  fullWidth?: boolean;
  /** Extra action-row buttons, passed to `ComposerDock`. */
  extraActions?: React.ReactNode;
  /** A bottom bar: one line until used, 44 px controls. See `ComposerDock`. */
  bar?: boolean;
  /**
   * The send button's name, its aria-label and tooltip (`TaskComposer`:
   * "Steer", "Follow up"). Omitted: "Send" ("Create follow-up task" without
   * live delivery).
   */
  sendLabel?: string;
  /** The task a send goes to, in the routing label's tooltip. See `ComposerDock`. */
  routeDetail?: string;
  /**
   * The surface the steering row is attributed to. Omitted: the client's
   * `"ui"`. A json-render app page sends `"app-page"`.
   */
  source?: SteeringSource;
  /**
   * Files to send with the message, controlled by the caller. Omit both to
   * keep the box text only.
   */
  attachments?: File[];
  onAttachmentsChange?: (files: File[]) => void;
  /** The send, owned by the caller (`useSteerSend`). Omitted: this box owns it. */
  send?: SteerSend;
  className?: string;
}

/** A steer with the files it carries: they upload to the task first. */
export interface SteerSendInput extends Omit<SteerTaskInput, "attachmentIds"> {
  attachments: File[];
}

/** A file did not upload, so nothing was sent. */
export class SteerUploadError extends Error {}

/**
 * Uploads the files to the steered task, then steers with their ids. All or
 * nothing: a steer that silently drops a screenshot misleads the agent, so a
 * failed upload withdraws the files that did upload and sends nothing. Its
 * `onSuccess` and `onError` run even after the box that sent it unmounts.
 */
export function useSteerSend({
  mutationKey,
  onSuccess,
  onError,
}: {
  mutationKey?: readonly unknown[];
  onSuccess?: (input: SteerSendInput) => void;
  onError?: (error: Error) => void;
} = {}) {
  const steerTask = useSteerTask();
  const navigate = useNavigate();
  return useMutation({
    mutationKey,
    mutationFn: async ({ attachments, ...input }: SteerSendInput) => {
      if (attachments.length === 0) return steerTask.mutateAsync(input);
      const result = await uploadComposeAttachments({ taskId: input.id, files: attachments });
      if (result.failed.length > 0) {
        // A leftover is only an unused attachment on the task.
        await Promise.allSettled(
          result.attachments.map((a) => deleteTaskAttachment(input.id, a.id)),
        );
        const label =
          result.failed.length === 1 ? result.failed[0].file.name : `${result.failed.length} files`;
        throw new SteerUploadError(
          `${label} failed to upload, so nothing was sent. Send again to retry.`,
        );
      }
      return steerTask.mutateAsync({
        ...input,
        attachmentIds: result.attachments.map((a) => a.id),
      });
    },
    onSuccess: (result, input) => {
      const promotedTaskId = result.promotedTaskId;
      toast.success(
        describeOutcome(result),
        promotedTaskId
          ? {
              action: {
                label: "Open",
                onClick: () => void navigate(`/tasks/${promotedTaskId}`),
              },
            }
          : undefined,
      );
      onSuccess?.(input);
    },
    onError,
  });
}

export type SteerSend = ReturnType<typeof useSteerSend>;

/** Statuses where the task has no live session yet: steering can only queue. */
const PRE_START_STATUSES = new Set<AgentTaskStatus>([
  "pending",
  "unassigned",
  "offered",
  "backlog",
]);

/** Human-readable summary of what the server actually did. */
function describeOutcome(result: SteerResult): string {
  switch (result.outcome) {
    case "steered":
      return "Interrupted. Delivered into the running turn.";
    case "queued":
      return result.degradedFrom === "steer"
        ? "Queued. This harness can't interrupt, so the agent reads it after the current turn."
        : "Queued. The agent reads it after the current turn.";
    case "promoted":
      return "This harness can't be steered. Created a follow-up task instead.";
  }
}

export function SteerComposer({
  taskId,
  supportedSteerModes,
  providerLabel,
  taskStatus,
  value,
  onValueChange,
  citations,
  people,
  placeholder,
  autoFocus,
  fullWidth,
  extraActions,
  bar,
  sendLabel,
  routeDetail,
  source,
  attachments,
  onAttachmentsChange,
  send,
  className,
}: SteerComposerProps) {
  const { userId } = useCurrentUser();
  // A Viewer's role cannot steer: no box that would only return 403.
  const maySteer = useCan("task.steer.own");
  const [internalDraft, setInternalDraft] = useState("");
  const [mode, setMode] = useState<SteerMode>("queue");
  const files = attachments ?? [];
  // Controlled when the caller supplies `value`; the internal state is then
  // never read, so there's no second source of truth to drift.
  const isControlled = value !== undefined;
  const draft = isControlled ? value : internalDraft;
  const setDraft = useCallback(
    (next: string) => {
      if (!isControlled) setInternalDraft(next);
      onValueChange?.(next);
    },
    [isControlled, onValueChange],
  );
  const ownSend = useSteerSend({
    onSuccess: (input) => {
      setDraft("");
      citations?.clear();
      people?.clear();
      if (input.attachments.length > 0) {
        onAttachmentsChange?.(files.filter((file) => !input.attachments.includes(file)));
      }
    },
  });
  const sending = send ?? ownSend;
  const isPending = sending.isPending;
  const uploadError = sending.error instanceof SteerUploadError ? sending.error.message : null;

  const modes = supportedSteerModes ?? ["queue"];
  const notStarted = taskStatus !== undefined && PRE_START_STATUSES.has(taskStatus);
  // Two independent reasons Interrupt can be off the table: the harness has no
  // interrupt path at all, or the task has no running turn yet.
  const canInterrupt = modes.includes("steer") && !notStarted;
  const hasLiveDelivery = modes.length > 0;
  const harness = providerLabel ?? "this harness";

  // Guard against a stale selection if the task's provider ever changes under
  // us (task moves to a different agent): never submit an unsupported mode.
  const effectiveMode: SteerMode = canInterrupt ? mode : "queue";

  const submit = () => {
    const message = messageWithCitations(draft, citations);
    if (message.length === 0 || isPending) return;
    sending.mutate({
      id: taskId,
      message,
      mode: effectiveMode,
      requestedByUserId: userId ?? undefined,
      source,
      attachments: files,
      shareWithUserIds: people?.shareWith,
    });
  };

  const routeLabel = !hasLiveDelivery
    ? `${harness} can't be steered: this creates a follow-up task`
    : notStarted
      ? "Queues until the session starts"
      : effectiveMode === "steer"
        ? "Interrupts the current turn"
        : canInterrupt
          ? "The agent reads it after the current turn"
          : `${harness} can't interrupt: the agent reads it after the current turn`;

  if (!maySteer) return null;
  return (
    <ComposerDock
      fullWidth={fullWidth}
      className={className}
      value={draft}
      onChange={setDraft}
      citations={citations}
      people={people}
      onSubmit={submit}
      isPending={isPending}
      isError={sending.isError && !uploadError}
      errorMessage={sending.error instanceof Error ? sending.error.message : "Failed to send"}
      pendingLabel={
        sending.variables?.attachments.length
          ? "Uploading files…"
          : hasLiveDelivery
            ? "Sending…"
            : "Creating follow-up task…"
      }
      attachments={onAttachmentsChange ? files : undefined}
      onAttachmentsChange={
        onAttachmentsChange
          ? (next) => {
              onAttachmentsChange(next);
              if (uploadError) sending.reset();
            }
          : undefined
      }
      attachmentErrorMessage={uploadError}
      // Short and calm: the routing label says when the message lands.
      placeholder={
        placeholder ??
        (userId
          ? hasLiveDelivery
            ? "Steer the task…"
            : "Follow up…"
          : "Pick an identity above to send messages.")
      }
      disabled={!userId}
      routeLabel={routeLabel}
      routeDetail={routeDetail}
      sendLabel={sendLabel ?? (hasLiveDelivery ? "Send" : "Create follow-up task")}
      autoFocus={autoFocus}
      extraActions={extraActions}
      bar={bar}
      modeControl={
        hasLiveDelivery ? (
          <SteerModeToggle
            value={effectiveMode}
            onChange={setMode}
            canInterrupt={canInterrupt}
            interruptDisabledReason={
              notStarted
                ? "This task hasn't started. Your message waits until it does."
                : `Interrupt isn't supported on ${harness}. The agent reads messages after the current turn.`
            }
            disabled={!userId || isPending}
            // 44 px options: the control's 2 px padding and border sit outside them.
            className={bar ? "h-12.5" : undefined}
          />
        ) : null
      }
    />
  );
}
