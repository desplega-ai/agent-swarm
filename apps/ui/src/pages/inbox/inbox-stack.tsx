/** The card of a stack: a line for each thing, and one answer for the lines that are checked. */

import { Check, Minus } from "lucide-react";
import { type KeyboardEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { ApprovalQuestion, InboxItem } from "@/api/types";
import { shortAgo } from "@/components/sessions-v2/sidebar/session-row";
import { QuestionFlow } from "@/components/shared/question-flow";
import { KeyHint } from "@/components/shared/questions/keyboard";
import { Button } from "@/components/ui/button";
import { useApprovalAnswer } from "@/hooks/use-approval-answer";
import { useIsPhone } from "@/hooks/use-mobile";
import { CONTROL_TARGET } from "@/lib/approval-shortcuts";
import { takenBy } from "@/lib/inbox-acts";
import { endsSoon } from "@/lib/inbox-names";
import { lineText, type Stack } from "@/lib/inbox-stacks";
import { useCan } from "@/lib/use-can";
import { cn } from "@/lib/utils";
import { OpenCard } from "./inbox-card";
import { DiscardButton } from "./inbox-discard";
import { ANSWERS, AnswerBand, AnswerBar, answerText, DoneButton, FORM, Item } from "./inbox-item";
import { InBar } from "./inbox-phone-bar";
import { StateMark } from "./inbox-source";
import { useStageFocus } from "./inbox-stage";
import type { Act, Return } from "./use-inbox-actions";
import { useInboxKeys } from "./use-inbox-keys";
import { useInboxPlainText } from "./use-inbox-text";

/** Lines of a stack of answers at first. Of questions, all show: the person must see each one. */
export const SHOWN = 5;
/** So long, a stack that came by itself does not hear Done. */
export const DEAF_MS = 600;
/** A press that it does not hear, and the next one so soon after it, belong together. */
export const FAST_MS = 300;

interface StackProps {
  stack: Stack;
  /** The lines that the person saw, and which of them are checked. */
  checks: ReadonlyMap<string, boolean>;
  onCheck: (lines: InboxItem[], on: boolean) => void;
  /** All lines show, also of a stack of answers. */
  unfolded: boolean;
  onUnfold: () => void;
  /** The id of the line that was open one by one: the stack starts there. */
  from: string | undefined;
  returns: ReadonlyMap<string, Return>;
  /** The person did not open it: it took the place of the card before. */
  isEarly: boolean;
  act: Act;
  /** Says why Done does not take some of these. */
  onNoDone: (items: InboxItem[]) => void;
  /** Mutes the workflow that asks. */
  onMute?: () => void;
  /** Shows the things one by one, from this one on. */
  onOpen: (line?: InboxItem) => void;
}

/** Many things with one answer. No answer is picked, so a second press by mistake does nothing. */
export function OpenStack({ isEarly, act, onNoDone, onMute, ...props }: StackProps) {
  const { stack, checks, onOpen } = props;
  const checked = stack.lines.filter(({ id }) => checks.get(id));
  useInboxKeys({
    Enter: ({ target }) => {
      // A button, and a line, hear Enter themselves.
      if (target instanceof Element && target.closest(CONTROL_TARGET)) return false;
      onOpen();
    },
  });
  const phone = useIsPhone();
  const band = useRef<HTMLElement | null>(null);
  const [sticks, setSticks] = useState(true);
  // On a phone, the lines keep half of the screen: many answers stand under them.
  useLayoutEffect(() => {
    const height = band.current?.offsetHeight ?? 0;
    const stage = band.current?.closest("[data-inbox-stage]")?.clientHeight ?? 0;
    setSticks(!phone || (height > 0 && stage - height >= window.innerHeight / 2));
  }, [phone]);
  const step = stack.choice ? `${stack.asker?.name ?? "Workflow"} continues` : "They move to Done";
  return (
    <OpenCard
      card={stack}
      story={{
        ...stack,
        events: [],
        eventsTruncated: false,
        things: [],
        sessions: [],
        next: [step],
      }}
      answer={
        <AnswerBand ref={band} sticks={sticks}>
          {stack.choice ? (
            <Answers choice={stack.choice} checked={checked} act={act} />
          ) : (
            <DoneAnswer {...{ checked, isEarly, act, onNoDone }} onOpen={() => onOpen()} />
          )}
        </AnswerBand>
      }
    >
      <Item item={{ ...stack, title: stack.heading }} act={act} onMute={onMute} things={checked} />
      <StackLines {...props} />
    </OpenCard>
  );
}

/** The lines are one stop for Tab. There the arrows move, Space or X checks, and Enter opens. */
function StackLines({
  stack,
  checks,
  onCheck,
  unfolded,
  onUnfold,
  from,
  returns,
  onOpen,
}: Omit<StackProps, "isEarly" | "act" | "onNoDone" | "onMute">) {
  const { lines } = stack;
  const root = useRef<HTMLDivElement | null>(null);
  const all = unfolded || stack.lane === "blocking";
  /** Where Tab stops: 0 is the box for all lines. */
  const [stop, setStop] = useState(0);
  const hold = useStageFocus();
  // Before the stage places a new card: then nothing moves.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when the person comes from a line.
  useLayoutEffect(() => {
    const at = lines.findIndex(({ id }) => id === from) + 1;
    if (at === 0) return;
    setStop(at);
    hold(boxes()[at] ?? null);
  }, [from]);
  const readable = useInboxPlainText();
  const shown = all ? lines : lines.slice(0, SHOWN);
  const boxes = () => [...(root.current?.querySelectorAll<HTMLElement>("[role=checkbox]") ?? [])];
  const onKeyDown = (event: KeyboardEvent) => {
    const at = boxes().indexOf(event.target as HTMLElement);
    if (at < 0 || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "ArrowDown") boxes()[at + 1]?.focus();
    else if (event.key === "ArrowUp") boxes()[at - 1]?.focus();
    else if (event.key.toLowerCase() === "x") boxes()[at]?.click();
    else if (event.key === "Enter") onOpen(shown[at - 1]);
    else return;
    event.preventDefault();
  };
  const box = (at: number, on: boolean | "mixed", name: string, some: InboxItem[]) => (
    // The shared Checkbox takes Enter, so Cmd+Enter would not send after a click on it.
    // biome-ignore lint/a11y/useSemanticElements: an <input> takes all single keys of the page
    <button
      type="button"
      role="checkbox"
      aria-checked={on}
      aria-label={name}
      tabIndex={at === Math.min(stop, shown.length) ? 0 : -1}
      onFocus={() => setStop(at)}
      onClick={() => onCheck(some, on !== true)}
      // The band with the answers covers the lower edge.
      className="flex min-h-9 shrink-0 cursor-pointer items-center rounded-md text-sm text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset scroll-mb-32 max-md:min-h-11"
    >
      <span className="flex w-9 justify-center max-md:w-11">
        <span
          className={cn(
            "flex size-4 items-center justify-center rounded-[4px] border border-muted-foreground/60",
            on && "border-primary bg-primary text-primary-foreground",
          )}
        >
          {on === true ? <Check className="size-3" strokeWidth={3} /> : null}
          {on === "mixed" ? <Minus className="size-3" strokeWidth={3} /> : null}
        </span>
      </span>
      {at === 0 ? <span className="pr-2.5">{name}</span> : null}
    </button>
  );
  const on = lines.filter(({ id }) => checks.get(id)).length;
  return (
    <div
      ref={root}
      role="presentation"
      onKeyDown={onKeyDown}
      className="-mx-5 flex flex-col border-t px-2.5 pt-2 max-md:-mx-4 max-md:px-0.5"
    >
      {box(0, on === lines.length || (on > 0 && "mixed"), `All ${lines.length}`, lines)}
      <ul aria-label={stack.title} className="flex flex-col">
        {shown.map((line, index) => {
          const words = lineText(line, stack, readable);
          const isNew = !checks.has(line.id);
          const name = [words.number, words.name, isNew && "New"].filter(Boolean).join(" ");
          return (
            <li key={line.id} className="group/line flex rounded-md hover:bg-accent">
              {box(index + 1, checks.get(line.id) ?? false, name, [line])}
              <LineText
                line={line}
                {...words}
                isNew={isNew}
                error={returns.get(line.id)?.error}
                onOpen={() => onOpen(line)}
              />
            </li>
          );
        })}
      </ul>
      {all || lines.length <= SHOWN ? null : (
        <Button
          size="sm"
          variant="ghost"
          className="ml-7 self-start text-muted-foreground max-md:ml-9 max-md:h-11"
          onClick={() => {
            flushSync(onUnfold);
            boxes()[SHOWN + 1]?.focus();
          }}
        >
          Show all {lines.length}
        </Button>
      )}
    </div>
  );
}

/**
 * What a line is, and what it says. A click opens it. A question has its text under its name, and an
 * answer next to it. A phone has room for the number of a pull request, and its title under it.
 */
function LineText({
  line,
  number,
  name,
  text,
  isNew,
  error,
  onOpen,
}: ReturnType<typeof lineText> & {
  line: InboxItem;
  isNew: boolean;
  /** Why its last answer did not work. */
  error: string | undefined;
  onOpen: () => void;
}) {
  const ends = endsSoon(line, Date.now());
  const isAnswer = line.lane !== "blocking";
  const under = Boolean(number && name);
  // Small gray text is too pale on a gray row.
  const quiet = "text-muted-foreground group-hover/line:text-foreground";
  const small = cn(quiet, "text-xs");
  return (
    <button
      type="button"
      tabIndex={-1}
      onClick={onOpen}
      className="flex min-w-0 flex-1 cursor-pointer flex-col justify-center py-1.5 pr-2.5 pl-1 text-left text-sm outline-none max-md:min-h-11"
    >
      <span className="flex w-full items-center gap-2">
        <span className={cn("truncate", isAnswer && text && "md:max-w-1/2 md:shrink-0")}>
          {number ? <span className={cn(name && quiet)}>{number} </span> : null}
          <span className={cn(under && "max-md:hidden")}>{name}</span>
        </span>
        {isAnswer ? (
          <span className={cn(small, "min-w-0 flex-1 truncate max-md:hidden")}>{text}</span>
        ) : null}
        {isNew ? <span className="shrink-0 text-xs font-medium text-primary">New</span> : null}
        <span className="ml-auto flex shrink-0 items-center gap-2 pl-2">
          <StateMark item={line} />
          <span className={cn(small, "min-w-7 text-right tabular-nums", ends && "text-foreground")}>
            {ends ?? shortAgo(line.at, Date.now())}
          </span>
        </span>
      </span>
      {under ? <span className="w-full truncate md:hidden">{name}</span> : null}
      {text ? (
        <span
          className={cn(
            small,
            "w-full truncate",
            isAnswer && "md:hidden",
            under && "max-md:hidden",
          )}
        >
          {text}
        </span>
      ) : null}
      {error ? (
        <span role="alert" className="text-xs text-status-error-strong">
          {error}
        </span>
      ) : null}
    </button>
  );
}

/** Done for all checked lines. Fast presses that go on from the card before must not close them. */
function DoneAnswer({
  checked,
  isEarly,
  act,
  onNoDone,
  onOpen,
}: Pick<StackProps, "isEarly" | "act" | "onNoDone"> & {
  checked: InboxItem[];
  onOpen: () => void;
}) {
  const { length } = takenBy(checked, false).done;
  /** When Done works. 0 is now. */
  const [readyAt, setReadyAt] = useState(() => (isEarly ? Date.now() + DEAF_MS : 0));
  useEffect(() => {
    if (!readyAt) return;
    const timer = setTimeout(() => setReadyAt(0), readyAt - Date.now());
    return () => clearTimeout(timer);
  }, [readyAt]);
  const done: Act = (_, ...answer) => {
    if (readyAt) return setReadyAt(Math.max(readyAt, Date.now() + FAST_MS));
    // Another window can have a new message since this card was drawn.
    const { done: items } = takenBy(checked, false);
    if (items.length > 0) act(items, ...answer);
    onNoDone(checked);
  };
  return (
    <InBar className={ANSWERS}>
      <DoneButton
        items={checked}
        act={done}
        main
        waits={readyAt > 0 || length === 0}
        label={`Done with ${length}`}
      />
      <Button size="sm" variant="ghost" aria-keyshortcuts="Enter" onClick={onOpen}>
        One by one <KeyHint>↵</KeyHint>
      </Button>
    </InBar>
  );
}

function Answers({
  choice: { questionId, type, options },
  checked,
  act,
}: {
  choice: NonNullable<InboxItem["choice"]>;
  checked: InboxItem[];
  act: Act;
}) {
  const answer = useApprovalAnswer();
  const discard = useCan("approval.cancel.any") ? (
    <DiscardButton items={checked} act={act} label={`Discard ${checked.length}`} />
  ) : null;
  const questions: ApprovalQuestion[] = [
    { id: questionId, type, options, label: "Your answer", required: true },
  ];
  return (
    <div className={FORM}>
      <QuestionFlow
        embedded
        alwaysListens
        questions={questions}
        // The lines are the question.
        renderQuestion={() => null}
        renderBar={(bar) => (
          <AnswerBar questions={questions} bar={bar} to={checked.length} aside={discard} />
        )}
        onSubmit={async (values) => {
          // The form stays as it is.
          if (checked.length === 0) throw new Error("No line is checked");
          act(checked, answerText(questions, values), ({ approval, choice }) =>
            answer(approval!.id, { [choice!.questionId]: values[questionId] }),
          );
          // The card leaves now: the form keeps its look until it is gone.
          return new Promise(() => {});
        }}
      />
    </div>
  );
}
