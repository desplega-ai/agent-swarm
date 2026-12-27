import { useQueryClient } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import {
  approvalRequestKey,
  useApprovalRequest,
  useCancelApprovalRequest,
  useRespondToApprovalRequest,
} from "@/api/hooks/use-approval-requests";
import { useWhoami } from "@/api/hooks/use-whoami";
import type { ApprovalQuestion, ApprovalRequest } from "@/api/types";
import { SessionNoAccess } from "@/components/sessions/session-conversation";
import { FadeIn } from "@/components/shared/fade-in";
import { AnswerView } from "@/components/shared/questions/answer-view";
import { withCatalogLabel } from "@/components/shared/questions/config-question-field";
import {
  KeyHint,
  ShortcutSheet,
  useFinePointer,
  useKeyboardShortcuts,
  useMediaQuery,
} from "@/components/shared/questions/keyboard";
import { otherChoice, useOptionPickers } from "@/components/shared/questions/option-pickers";
import { QuestionCard } from "@/components/shared/questions/question-card";
import { optionValues, QuestionField } from "@/components/shared/questions/question-field";
import { DISCARD_REASON, DiscardButton, SubmitBar } from "@/components/shared/questions/submit-bar";
import type { StatusTone } from "@/components/shared/status-icon";
import {
  DetailPageBody,
  DetailPageRail,
  QuickStat,
  QuickStats,
  Relationship,
  Relationships,
} from "@/components/ui/detail-page-layout";
import { Skeleton } from "@/components/ui/skeleton";
import { useCurrentUser } from "@/contexts/current-user-context";
import { useApprovalDraft } from "@/lib/approval-drafts";
import {
  answerHint,
  answerProgress,
  approvalRequestSource,
  cannotAnswerReason,
  formatApprovalAnswer,
  hasAnswered,
  humanizeSeconds,
  isAnswered,
  isNamedApprover,
  OPERATOR_RESPONDER,
  respondErrorMessage,
} from "@/lib/approval-format";
import { type DetailShortcut, matchDetailShortcut } from "@/lib/approval-shortcuts";
import { useCan, useGrantsState } from "@/lib/use-can";
import { formatSmartTime } from "@/lib/utils";
import { ApprovalVotes } from "../components/approval-votes";
import { RequestHeader, SOURCE_LABEL } from "../components/request-header";

/** Above this many questions, answered cards fold to one line. */
const COMPACT_AFTER = 5;

const RESOLVED_TONE: Record<string, StatusTone> = {
  success: "success",
  error: "error",
  neutral: "saved",
  empty: "none",
};

function keyHintFor(question: ApprovalQuestion) {
  switch (question.type) {
    // Approve/Reject, Yes/No and options carry their own keycaps.
    case "multi-select":
      return "1–9, Space";
    case "text":
    case "config":
      return "↵ to type";
    default:
      return null;
  }
}

export default function ApprovalRequestDetailPage() {
  const { id = "" } = useParams<{ id: string }>();
  const { user } = useCurrentUser();
  const { data: request, isPending, error } = useApprovalRequest(id);
  // A poll without data clears the error while it runs, so the refusal stays here until it ends.
  const reader = `${id} ${user?.id}`;
  const [refused, setRefused] = useState<string | null>(null);
  const is403 = error?.status === 403;
  if (!isPending && is403 !== (refused === reader)) setRefused(is403 ? reader : null);

  // Before the data: the last answer stays in the cache after a share ended.
  if (refused === reader) {
    return <SessionNoAccess />;
  }

  if (isPending) {
    return (
      <div className="flex-1 min-h-0 overflow-y-auto space-y-4">
        <Skeleton className="h-6 w-40" />
        <Skeleton className="h-8 w-3/4" />
        <Skeleton className="h-4 w-1/2" />
        <Skeleton className="h-36 rounded-xl" />
        <Skeleton className="h-36 rounded-xl" />
      </div>
    );
  }

  if (!request) {
    return (
      <div className="flex-1 min-h-0 flex items-center justify-center text-muted-foreground">
        Approval request not found
      </div>
    );
  }

  // Keyed by id: a different request starts with a clean draft.
  return <ApprovalRequestView key={request.id} request={request} />;
}

function ApprovalRequestView({ request }: { request: ApprovalRequest }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const respondMutation = useRespondToApprovalRequest();
  const cancelMutation = useCancelApprovalRequest();
  const { user } = useCurrentUser();
  const whoami = useWhoami(true);
  const reduceMotion = useReducedMotion();
  const finePointer = useFinePointer();
  const desktop = useMediaQuery("(min-width: 1024px)");

  const draft = useApprovalDraft(request);
  const [responses, setResponses] = useState<Record<string, unknown>>(draft.initial);
  const [error, setError] = useState<string | null>(null);
  const [attempted, setAttempted] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [collapsedOverride, setCollapsedOverride] = useState<Record<string, boolean>>({});
  const [cursors, setCursors] = useState<Record<string, number>>({});
  const pickers = useOptionPickers();
  const [sheetOpen, setSheetOpen] = useState(false);
  /** Set when this tab's answer was recorded but the policy needs more approvals. */
  const [answeredHere, setAnsweredHere] = useState(false);
  const cards = useRef<(HTMLElement | null)[]>([]);
  const top = useRef<HTMLDivElement>(null);

  const questions = useMemo(() => request.questions.map(withCatalogLabel), [request.questions]);
  const isPending = request.status === "pending";
  // The server records the responder from the credential: the token's user,
  // or `operator` for the shared key, whoever is picked in the switcher.
  const myResponder =
    whoami.data?.kind === "user"
      ? (whoami.data.user?.id ?? null)
      : whoami.data?.kind === "operator"
        ? OPERATOR_RESPONDER
        : null;
  const answeredByMe = answeredHere || hasAnswered(request, myResponder);
  // A Viewer cannot answer: no approve or reject, only the request itself.
  const canRespond = useCan("approval.respond");
  const roleNames = useGrantsState().grants?.roles;
  // Pending and not yet answered from this credential: the form is live.
  const editing = isPending && !answeredByMe && canRespond && request.viewerCanRespond !== false;
  const myVote = answeredByMe
    ? (request.approvals?.find((vote) => vote.responder === myResponder) ??
      request.approvals?.at(-1))
    : undefined;
  const shownResponses = isPending ? myVote?.responses : request.responses;
  const compact = questions.length > COMPACT_AFTER;
  const submitting = respondMutation.isPending;
  const progress = useMemo(() => answerProgress(questions, responses), [questions, responses]);
  const saveDraft = draft.save;
  useEffect(() => {
    if (editing) saveDraft(responses);
  }, [editing, responses, saveDraft]);

  const firstOpenIndex = useMemo(
    () => questions.findIndex((question) => !isAnswered(question, responses[question.id])),
    [questions, responses],
  );
  const targetIndex = activeIndex >= 0 ? activeIndex : Math.max(firstOpenIndex, 0);

  const focusCard = useCallback(
    (index: number) => {
      const card = cards.current[index];
      setActiveIndex(index);
      if (!card) return;
      card.focus({ preventScroll: true });
      card.scrollIntoView({ block: "nearest", behavior: reduceMotion ? "auto" : "smooth" });
    },
    [reduceMotion],
  );

  const isCollapsed = (question: ApprovalQuestion, index: number): boolean | null => {
    if (editing) {
      if (!compact || !isAnswered(question, responses[question.id])) return null;
      return collapsedOverride[question.id] ?? index !== activeIndex;
    }
    if (!question.description) return null;
    return collapsedOverride[question.id] ?? true;
  };

  const handleSubmit = async () => {
    // The ⌘/Ctrl+Enter shortcut reaches here too, so a discard in flight blocks it.
    if (!editing || submitting || cancelMutation.isPending) return;
    if (progress.blockedReason) {
      setAttempted(true);
      const firstBlocked = questions.findIndex((question) =>
        Boolean(answerHint(question, responses[question.id])),
      );
      if (firstBlocked >= 0) focusCard(firstBlocked);
      return;
    }
    setError(null);
    try {
      const result = await respondMutation.mutateAsync({
        id: request.id,
        responses,
        // A display hint only: the server records who answered from the
        // credential and stores this as the unverified `claimedRespondedBy`.
        claimedRespondedBy: user?.email ?? user?.name ?? undefined,
      });
      // A 200 is not a resolution: an `all` / `{ min: N }` request stays
      // pending until enough approve. Either way, swap in the server's view
      // from the response: no refetch flash.
      if (result.approvalRequest.status === "pending") setAnsweredHere(true);
      queryClient.setQueryData(approvalRequestKey(request.id, user?.id), result);
      // Drop the typed answers (a config secret among them) once the server has them.
      draft.clear();
      setResponses({});
      setActiveIndex(-1);
      top.current?.scrollIntoView({ block: "start", behavior: reduceMotion ? "auto" : "smooth" });
    } catch (e) {
      setError(respondErrorMessage(e));
    }
  };

  const handleDiscard = async () => {
    if (!isPending || submitting || cancelMutation.isPending) return;
    setError(null);
    try {
      const result = await cancelMutation.mutateAsync({ id: request.id, reason: DISCARD_REASON });
      queryClient.setQueryData(approvalRequestKey(request.id, user?.id), {
        approvalRequest: result.approvalRequest,
      });
      setActiveIndex(-1);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to discard request");
    }
  };

  /** Answer and, from the keyboard, move on to the next open question. */
  const answer = (index: number, value: unknown, advance: boolean) => {
    const question = questions[index];
    const next = { ...responses, [question.id]: value };
    setResponses(next);
    setError(null);
    if (!advance) return;
    const after = questions.findIndex((q, i) => i > index && !isAnswered(q, next[q.id]));
    if (after >= 0) focusCard(after);
  };

  const onShortcut = (action: DetailShortcut): boolean | undefined => {
    const n = questions.length;
    const question = questions[targetIndex];
    switch (action.type) {
      case "next":
        focusCard(activeIndex < 0 ? targetIndex : Math.min(activeIndex + 1, n - 1));
        return;
      case "prev":
        focusCard(activeIndex < 0 ? targetIndex : Math.max(activeIndex - 1, 0));
        return;
      case "help":
        setSheetOpen(true);
        return;
      case "back":
        void navigate("/approval-requests");
        return;
      case "leave-field": {
        const card = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>(
          "[data-question-index]",
        );
        (document.activeElement as HTMLElement | null)?.blur();
        card?.focus({ preventScroll: true });
        return;
      }
      case "submit":
        void handleSubmit();
        return;
      case "expand": {
        if (!question) return false;
        const collapsed = isCollapsed(question, targetIndex);
        if (collapsed === null) return false;
        setCollapsedOverride((prev) => ({ ...prev, [question.id]: !collapsed }));
        return;
      }
    }
    if (!editing || submitting || !question) return false;
    const values = optionValues(question);
    switch (action.type) {
      case "approve":
      case "reject":
        if (question.type !== "approval") return false;
        answer(targetIndex, { approved: action.type === "approve" }, true);
        return;
      case "other":
      case "pick": {
        const value = action.type === "other" ? otherChoice(question) : values[action.index];
        if (value === undefined) return false;
        if (question.type === "boolean") answer(targetIndex, value === "yes", true);
        else if (question.type === "single-select")
          // Other opens its text field: stay on this question.
          answer(
            targetIndex,
            pickers.pick(question, responses[question.id], value),
            value !== otherChoice(question),
          );
        else if (question.type === "multi-select") {
          answer(targetIndex, pickers.pick(question, responses[question.id], value), false);
          setCursors((prev) => ({ ...prev, [question.id]: values.indexOf(value) }));
          setActiveIndex(targetIndex);
        } else return false;
        return;
      }
      case "cursor": {
        if (question.type !== "multi-select" || values.length === 0) return false;
        const current = cursors[question.id] ?? -1;
        const next = (current + action.delta + values.length) % values.length;
        setCursors((prev) => ({ ...prev, [question.id]: next }));
        setActiveIndex(targetIndex);
        return;
      }
      case "toggle": {
        if (question.type !== "multi-select" || values.length === 0) return false;
        const cursor = Math.max(cursors[question.id] ?? 0, 0);
        answer(targetIndex, pickers.pick(question, responses[question.id], values[cursor]), false);
        setCursors((prev) => ({ ...prev, [question.id]: cursor }));
        setActiveIndex(targetIndex);
        return;
      }
      case "edit": {
        if (question.type !== "text" && question.type !== "config") return false;
        cards.current[targetIndex]?.querySelector<HTMLElement>("input, textarea")?.focus();
        setActiveIndex(targetIndex);
        return;
      }
    }
    return false;
  };

  useKeyboardShortcuts(matchDetailShortcut, onShortcut);

  const cardsList = questions.map((question, index) => {
    const response = editing ? responses[question.id] : shownResponses?.[question.id];
    const collapsed = isCollapsed(question, index);
    const focused = index === activeIndex;
    const showKeys = finePointer && editing && index === targetIndex;
    let tone: StatusTone;
    let label: string;
    let hint: string | null = null;
    if (editing) {
      const answered = isAnswered(question, response);
      const touched = question.id in responses;
      hint = touched || attempted ? answerHint(question, response) : null;
      tone = answered ? "done" : hint ? "error" : "dirty";
      label = answered
        ? "Answered"
        : hint
          ? hint
          : question.required
            ? "Needs an answer"
            : "Optional";
    } else {
      const formatted = formatApprovalAnswer(question, response);
      tone = RESOLVED_TONE[formatted.tone] ?? "saved";
      label = formatted.text;
    }
    const hintText = showKeys ? keyHintFor(question) : null;
    return (
      <QuestionCard
        key={question.id}
        ref={(el) => {
          cards.current[index] = el;
        }}
        question={question}
        index={index}
        statusTone={tone}
        statusLabel={label}
        focused={focused}
        beam={editing && !submitting && index === firstOpenIndex}
        collapsed={collapsed}
        onToggleCollapsed={() =>
          setCollapsedOverride((prev) => ({ ...prev, [question.id]: !collapsed }))
        }
        answer={response}
        hint={hint}
        keyHint={hintText ? <KeyHint className="px-1.5">{hintText}</KeyHint> : null}
        onActivate={() => setActiveIndex(index)}
      >
        {editing ? (
          <QuestionField
            question={question}
            value={response}
            onChange={(value) => answer(index, value, false)}
            disabled={submitting}
            cursor={focused ? (cursors[question.id] ?? -1) : -1}
            pickRef={pickers.refFor(question.id)}
            showKeys={showKeys}
            onSubmitShortcut={handleSubmit}
            configState={request.configState?.[question.id]}
          />
        ) : collapsed === null || collapsed === false ? (
          <AnswerView question={question} response={response} />
        ) : null}
      </QuestionCard>
    );
  });

  const main = (
    <AnimatePresence mode="wait" initial={false}>
      <motion.div
        key={editing ? "answering" : "answered"}
        exit={{ opacity: 0, transition: { duration: 0.12 } }}
        className="flex flex-col"
      >
        <FadeIn className="flex flex-col gap-3">
          <ApprovalVotes request={request} />
          {cardsList}
          {!isPending && request.responses ? (
            <details className="group rounded-lg border border-border-subtle px-3 py-2 text-xs text-muted-foreground">
              {/* Lucide chevron instead of the native ▶ marker, like the rest of the page. */}
              <summary className="flex cursor-pointer list-none select-none items-center gap-1.5 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 [&::-webkit-details-marker]:hidden">
                <ChevronRight
                  className="size-3.5 shrink-0 transition-transform group-open:rotate-90"
                  aria-hidden
                />
                Raw responses
              </summary>
              <pre className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px]">
                {JSON.stringify(request.responses, null, 2)}
              </pre>
            </details>
          ) : null}
        </FadeIn>
        {/* Room for the fixed phone bar under the last card. */}
        {editing ? <div aria-hidden className="h-28 md:hidden" /> : null}
        {isPending && !answeredByMe && !canRespond ? (
          <output className="mt-3 block rounded-xl border border-border-subtle bg-muted/40 px-4 py-3 text-xs text-muted-foreground">
            {cannotAnswerReason(isNamedApprover(request.approvers, user, roleNames))}
          </output>
        ) : null}
        {isPending && !editing && (answeredByMe || canRespond) ? (
          <div className="mt-3 flex items-center gap-3 rounded-xl border border-border-subtle bg-muted/40 px-4 py-3">
            <output className="block min-w-0 flex-1 text-xs text-muted-foreground">
              {answeredByMe
                ? "Your approval is recorded. The request stays pending until enough people approve it."
                : "Only the people this request is for can answer it."}
              {error ? <span className="block text-status-error-strong">{error}</span> : null}
            </output>
            <DiscardButton
              request={request}
              disabled={false}
              discarding={cancelMutation.isPending}
              onDiscard={() => void handleDiscard()}
            />
          </div>
        ) : null}
        {editing ? (
          <SubmitBar
            request={request}
            progress={progress}
            submitting={submitting}
            discarding={cancelMutation.isPending}
            error={error}
            onSubmit={() => void handleSubmit()}
            onDiscard={() => void handleDiscard()}
          />
        ) : null}
      </motion.div>
    </AnimatePresence>
  );

  // The header shows the same facts below `lg`; the outcome is in its banner at every width.
  const hasSourceLink = Boolean(request.workflowRunId || request.sourceTaskId);
  const rail = desktop ? (
    <DetailPageRail>
      <QuickStats>
        <QuickStat label="Created" value={formatSmartTime(request.createdAt)} />
        {hasSourceLink ? null : (
          <QuickStat label="Source" value={SOURCE_LABEL[approvalRequestSource(request)]} />
        )}
        {request.timeoutSeconds && request.status !== "timeout" ? (
          <QuickStat label="Timeout" value={humanizeSeconds(request.timeoutSeconds)} />
        ) : null}
      </QuickStats>
      {hasSourceLink ? (
        <Relationships>
          {request.workflowRunId ? (
            <Relationship label="Workflow run" to={`/workflow-runs/${request.workflowRunId}`} />
          ) : null}
          {request.sourceTaskId ? (
            <Relationship label="Source task" to={`/tasks/${request.sourceTaskId}`} />
          ) : null}
        </Relationships>
      ) : null}
    </DetailPageRail>
  ) : undefined;

  return (
    <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden">
      <div ref={top} className="flex scroll-mt-4 flex-col gap-5">
        <RequestHeader
          request={request}
          showKeys={finePointer}
          onOpenShortcuts={() => setSheetOpen(true)}
        />
        <DetailPageBody main={main} rail={rail} />
      </div>
      <ShortcutSheet open={sheetOpen} onOpenChange={setSheetOpen} />
    </div>
  );
}
