import { AnimatePresence, motion, useIsPresent, useReducedMotion } from "motion/react";
import { type KeyboardEvent, type ReactNode, useCallback, useMemo, useRef, useState } from "react";
import type { ApprovalQuestion, ApprovalRequest } from "@/api/types";
import { FadeIn } from "@/components/shared/fade-in";
import {
  KeyHint,
  useFinePointer,
  useKeyboardShortcuts,
} from "@/components/shared/questions/keyboard";
import { otherChoice, useOptionPickers } from "@/components/shared/questions/option-pickers";
import { QuestionCard } from "@/components/shared/questions/question-card";
import { optionValues, QuestionField } from "@/components/shared/questions/question-field";
import { QuestionLine, QuestionText } from "@/components/shared/questions/question-line";
import { SubmitBar } from "@/components/shared/questions/submit-bar";
import type { StatusTone } from "@/components/shared/status-icon";
import { Button } from "@/components/ui/button";
import {
  type AnswerProgress,
  answerHint,
  answerProgress,
  formatApprovalAnswer,
  isAnswered,
  selectionRange,
} from "@/lib/approval-format";
import { type DetailShortcut, isTypingTarget, matchDetailShortcut } from "@/lib/approval-shortcuts";
import { plainText } from "@/lib/plain-text";
import { cn } from "@/lib/utils";

export type QuestionFlowValues = Record<string, unknown>;

/** What a host needs to draw the bar with the button that sends. */
export interface QuestionFlowBar {
  values: QuestionFlowValues;
  progress: AnswerProgress;
  /** While an answer is missing, this goes to its question. */
  submit: () => void;
}

/** SubmitBar hides Discard for any request that is not pending. */
const NO_DISCARD: Pick<ApprovalRequest, "status" | "workflowRunId"> = {
  status: "approved",
  workflowRunId: null,
};

/** These work without the pointer or the focus on an `alwaysListens` flow. The page has the rest. */
const ANSWER_KEYS: ReadonlySet<DetailShortcut["type"]> = new Set([
  "approve",
  "reject",
  "pick",
  "other",
  "edit",
  "submit",
]);

function keyHintFor(question: ApprovalQuestion) {
  if (question.type === "multi-select") return "1–9, Space";
  if (question.type === "text") return "↵ to type";
  return null;
}

/**
 * The Approvals answer flow (`pages/approval-requests/[id]/page.tsx`) for
 * short in-product forms: the QuestionCard + QuestionField stack,
 * J/K/1-9/Enter keys, the SubmitBar with its ticking counter, and a fade swap
 * to `done` once `onSubmit` resolves.
 *
 * Keys listen only while the pointer or focus is inside the flow, because
 * several flows can be mounted at once. Focus wins over hover: a hovered flow
 * yields its keys while focus sits inside another flow. A host with one flow
 * can set `alwaysListens`.
 */
export function QuestionFlow({
  questions,
  initialValues = {},
  footer,
  done,
  onSubmit,
  onChange,
  foldAnswered,
  submitLabel,
  beam = false,
  embedded = false,
  alwaysListens = false,
  renderQuestion,
  renderBar,
  lineName = plainText,
}: {
  questions: ApprovalQuestion[];
  /** Pre-filled answers (for example a website from the email domain). Read on mount. */
  initialValues?: QuestionFlowValues;
  /** Shown under the cards, above the submit bar (consent copy, a perk). */
  footer?: ReactNode;
  /** The view after a successful submit. */
  done?: (values: QuestionFlowValues) => ReactNode;
  /**
   * Sends the answers. The submit bar spins while it is pending. A rejection
   * shows its message in the submit bar and keeps the answers.
   */
  onSubmit: (values: QuestionFlowValues) => Promise<void>;
  /** Every answer change before submit (not called for `initialValues`). */
  onChange?: (values: QuestionFlowValues) => void;
  /** Fold answered cards to one line. Approvals does this above 5 questions. */
  foldAnswered?: boolean;
  /** The submit button text. Unset, it reads "Submit answers" (or "Submit and reject"). */
  submitLabel?: string;
  /**
   * The swarm waits on these answers: the amber border beam marks the first open
   * question. Leave it off on an optional form.
   */
  beam?: boolean;
  /**
   * Inside a host card: one line for each question and one of them open (a single question has no
   * line), and the submit bar as the card footer.
   */
  embedded?: boolean;
  /**
   * The answer keys also work while the pointer and the focus are somewhere else on the page. J and K
   * always stay with the page. So do Up and Down outside of a list of questions, and Left, Right,
   * Space and O then.
   */
  alwaysListens?: boolean;
  /**
   * Draws the text of a question in place of its label, its description and its marks. Null when
   * the host shows it already. A screen reader then hears "Your answer" as the name of the answers.
   */
  renderQuestion?: (question: ApprovalQuestion) => ReactNode;
  /** Draws the bar in place of the `SubmitBar`. */
  renderBar?: (bar: QuestionFlowBar) => ReactNode;
  /** The label of a question in its line, where it draws no Markdown. */
  lineName?: (label: string) => string;
}) {
  const reduceMotion = useReducedMotion();
  const finePointer = useFinePointer();
  const [responses, setResponses] = useState<QuestionFlowValues>(initialValues);
  const [attempted, setAttempted] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [collapsedOverride, setCollapsedOverride] = useState<Record<string, boolean>>({});
  const [cursors, setCursors] = useState<Record<string, number>>({});
  const pickers = useOptionPickers();
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hovered, setHovered] = useState(false);
  const [focusWithin, setFocusWithin] = useState(false);
  const isNear = hovered || focusWithin;
  const isPresent = useIsPresent();
  const cards = useRef<(HTMLElement | null)[]>([]);
  const rootRef = useRef<HTMLDivElement>(null);

  const compact = !embedded && (foldAnswered ?? questions.length > 5);
  const listed = embedded && questions.length > 1;
  const progress = useMemo(() => answerProgress(questions, responses), [questions, responses]);
  const firstOpenIndex = useMemo(
    () => questions.findIndex((question) => !isAnswered(question, responses[question.id])),
    [questions, responses],
  );
  const targetIndex = activeIndex >= 0 ? activeIndex : Math.max(firstOpenIndex, 0);

  const focusCard = useCallback(
    (index: number) => {
      setActiveIndex(index);
      const card = cards.current[index];
      card?.focus({ preventScroll: true });
      const show = (behavior: ScrollBehavior) =>
        card?.scrollIntoView({ block: "nearest", behavior });
      // A line gets its height with the next render.
      if (listed) requestAnimationFrame(() => show("auto"));
      else show(reduceMotion ? "auto" : "smooth");
    },
    [reduceMotion, listed],
  );

  const isCollapsed = (question: ApprovalQuestion, index: number): boolean | null => {
    if (!compact || !isAnswered(question, responses[question.id])) return null;
    return collapsedOverride[question.id] ?? index !== activeIndex;
  };

  const handleSubmit = async () => {
    if (submitting || submitted) return;
    if (progress.blockedReason) {
      setAttempted(true);
      const firstBlocked = questions.findIndex((question) =>
        Boolean(answerHint(question, responses[question.id])),
      );
      if (firstBlocked >= 0) focusCard(firstBlocked);
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await onSubmit(responses);
      setSubmitted(true);
      setActiveIndex(-1);
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : "Could not send. Try again.");
    } finally {
      setSubmitting(false);
    }
  };

  /** The same as `responses`, also before the next render. */
  const latest = useRef(responses);
  const update = (next: QuestionFlowValues) => {
    latest.current = next;
    setResponses(next);
    setError(null);
    onChange?.(next);
  };

  const answer = (index: number, value: unknown, advance: boolean) => {
    const next = { ...responses, [questions[index].id]: value };
    update(next);
    if (advance) goOn(index);
  };

  /** To the next question without an answer. */
  const goOn = (index: number) => {
    const after = questions.findIndex((q, i) => i > index && !isAnswered(q, latest.current[q.id]));
    if (after >= 0) focusCard(after);
  };

  /** A field and a row of segments take their arrows themselves. */
  const onListKey = (event: KeyboardEvent) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (!step || event.defaultPrevented || isTypingTarget(event.target)) return;
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    event.preventDefault();
    const to = targetIndex + step;
    if (to >= 0 && to < questions.length) focusCard(to);
  };

  const onShortcut = (action: DetailShortcut): boolean | undefined => {
    // Every enabled flow hears the key, and the first to handle it prevents
    // the rest. The focused flow answers, and the hovered one when none has
    // the focus.
    const near =
      document.activeElement?.closest("[data-question-flow]") ??
      document.querySelector("[data-question-flow]:hover");
    if (near && near !== rootRef.current) return false;
    if (alwaysListens && !focusWithin && isTypingTarget(document.activeElement)) return false;
    if (!isNear && !ANSWER_KEYS.has(action.type)) return false;
    if (alwaysListens && (action.type === "next" || action.type === "prev")) return false;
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
      case "back":
        return false;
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
    if (submitting || !question) return false;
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

  // The flow's own dialog or popover (the identity modal, the bell) does not block its keys.
  // On its way out, a flow does not take the keys of the next one.
  useKeyboardShortcuts(
    matchDetailShortcut,
    onShortcut,
    isPresent && !submitted && (isNear || alwaysListens),
    rootRef,
  );

  const cardsList = questions.map((question, index) => {
    const response = responses[question.id];
    const collapsed = isCollapsed(question, index);
    const focused = index === activeIndex;
    const showKeys = finePointer && index === targetIndex;
    const answered = isAnswered(question, response);
    const hint = question.id in responses || attempted ? answerHint(question, response) : null;
    const tone: StatusTone = answered ? "done" : hint ? "error" : "dirty";
    const label = answered
      ? "Answered"
      : (hint ?? (question.required ? "Needs an answer" : "Optional"));
    const hintText = showKeys && !renderQuestion ? keyHintFor(question) : null;
    const field = (
      <QuestionField
        question={renderQuestion ? { ...question, label: "Your answer" } : question}
        value={response}
        onChange={(value) => answer(index, value, false)}
        disabled={submitting}
        cursor={focused ? (cursors[question.id] ?? -1) : -1}
        pickRef={pickers.refFor(question.id)}
        // The bar of the host shows the key that sends a text.
        showKeys={showKeys && !(renderBar && question.type === "text")}
        onSubmitShortcut={handleSubmit}
      />
    );
    const card = (el: HTMLElement | null) => {
      cards.current[index] = el;
    };
    if (listed) {
      const range = question.type === "multi-select" && !hint ? selectionRange(question) : null;
      const isOptional = !question.required && questions.some(({ required }) => required);
      return (
        <QuestionLine
          key={question.id}
          ref={card}
          index={index}
          name={lineName(question.label)}
          answer={answered ? formatApprovalAnswer(question, response).text : null}
          statusTone={tone}
          // The answer stands in the line, and a word at each open question would be noise.
          statusLabel={tone === "error" ? "Needs a fix" : undefined}
          open={index === targetIndex}
          onOpen={() => focusCard(index)}
        >
          {renderQuestion ? renderQuestion(question) : <QuestionText question={question} />}
          {range || isOptional ? (
            <span className="text-xs text-muted-foreground">
              {[isOptional && "Optional", range].filter(Boolean).join(", ")}
            </span>
          ) : null}
          <div
            role="presentation"
            // One pick is the whole answer. An arrow key also picks, and stays here.
            onClick={(event) => {
              const isPick = (event.target as Element).closest("[role=radio]");
              if (isPick && isAnswered(question, latest.current[question.id])) goOn(index);
            }}
          >
            {field}
          </div>
          {hint ? <p className="text-xs text-status-error-strong">{hint}</p> : null}
          {answered && !question.required ? (
            <Button
              size="sm"
              variant="ghost"
              className="-my-1 -ml-2.5 self-start text-muted-foreground max-md:h-11"
              disabled={submitting}
              onClick={() => {
                answer(index, undefined, false);
                cards.current[index]?.focus({ preventScroll: true });
              }}
            >
              Clear
            </Button>
          ) : null}
        </QuestionLine>
      );
    }
    return (
      <QuestionCard
        key={question.id}
        ref={card}
        question={question}
        index={index}
        statusTone={tone}
        statusLabel={label}
        focused={focused}
        beam={beam && !embedded && !submitting && index === firstOpenIndex}
        plain={embedded}
        collapsed={collapsed}
        onToggleCollapsed={() =>
          setCollapsedOverride((prev) => ({ ...prev, [question.id]: !collapsed }))
        }
        answer={response}
        hint={hint}
        keyHint={hintText ? <KeyHint className="px-1.5">{hintText}</KeyHint> : null}
        onActivate={() => setActiveIndex(index)}
        text={renderQuestion?.(question)}
      >
        {field}
      </QuestionCard>
    );
  });

  const questionsView = listed ? (
    <ul aria-label="Questions" onKeyDown={onListKey} className="flex flex-col pb-1.5">
      {cardsList}
    </ul>
  ) : (
    cardsList
  );

  return (
    <div
      ref={rootRef}
      // The next flow must not find one that is on its way out, still under the pointer.
      data-question-flow={isPresent ? "" : undefined}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onFocus={() => setFocusWithin(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null))
          setFocusWithin(false);
      }}
    >
      <AnimatePresence mode="wait" initial={false}>
        <motion.div
          key={submitted ? "done" : "answering"}
          exit={{ opacity: 0, transition: { duration: 0.12 } }}
          className="flex flex-col"
        >
          {submitted ? (
            <FadeIn className="flex flex-col gap-3">{done?.(responses)}</FadeIn>
          ) : (
            <>
              <FadeIn className={cn("flex flex-col", !embedded && "gap-3")}>
                {questionsView}
                {footer}
              </FadeIn>
              {renderBar ? (
                renderBar({ values: responses, progress, submit: handleSubmit })
              ) : (
                <SubmitBar
                  request={NO_DISCARD}
                  progress={progress}
                  submitting={submitting}
                  discarding={false}
                  error={error}
                  onSubmit={handleSubmit}
                  onDiscard={() => {}}
                  label={submitLabel}
                  embedded={embedded}
                />
              )}
            </>
          )}
        </motion.div>
      </AnimatePresence>
    </div>
  );
}
