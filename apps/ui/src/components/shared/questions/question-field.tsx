import { Check, CircleCheck, CircleX } from "lucide-react";
import { type ReactNode, type Ref, useEffect, useImperativeHandle, useRef, useState } from "react";
import type { ApprovalConfigState, ApprovalQuestion } from "@/api/types";
import { Input } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { WRAP } from "./answer-view";
import { ConfigQuestionField } from "./config-question-field";
import { KeyHint, MOD } from "./keyboard";
import { type OptionPicker, otherChoice, pickedAnswer } from "./option-pickers";

type Options = NonNullable<ApprovalQuestion["options"]>;

/** Segmented options fit on a phone only when they are few and short. */
export function usesSegmented(question: ApprovalQuestion): boolean {
  if (question.type === "approval" || question.type === "boolean") return true;
  if (question.type !== "single-select") return false;
  const options = choiceOptions(question);
  return (
    options.length >= 2 &&
    options.length <= 3 &&
    options.every((option) => !option.description && option.label.length <= 16)
  );
}

/** A select's choices: its options, then "Other" when it takes a typed answer. */
function choiceOptions(question: ApprovalQuestion): Options {
  const options = question.options ?? [];
  const other = otherChoice(question);
  return other === undefined ? options : [...options, { value: other, label: "Other" }];
}

/** The option values the number keys map to, in order (Other last). */
export function optionValues(question: ApprovalQuestion): string[] {
  if (question.type === "boolean") return ["yes", "no"];
  return choiceOptions(question).map((option) => option.value);
}

/**
 * The #1604 SegmentedControl, full width with 44px targets on phones, and a
 * tone for the pill (approve = green, reject = red) set from outside, since
 * the control itself only knows the amber pill. Each radio gets its
 * `aria-keyshortcuts` after render (the control does not forward props).
 */
export function DecisionSegments<T extends string>({
  value,
  onValueChange,
  options,
  keys,
  tone,
  label,
  disabled,
}: {
  value: T | null;
  onValueChange: (value: T) => void;
  options: { value: T; label: ReactNode; tooltip?: ReactNode }[];
  keys: string[];
  tone: "success" | "error" | null;
  label: string;
  disabled: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const radios = ref.current?.querySelectorAll('[role="radio"]') ?? [];
    radios.forEach((radio, index) => {
      if (keys[index]) radio.setAttribute("aria-keyshortcuts", keys[index]);
    });
  });
  return (
    <div ref={ref} className="w-full sm:w-auto">
      <SegmentedControl
        aria-label={label}
        value={value}
        onValueChange={onValueChange}
        options={options}
        disabled={disabled}
        className={cn(
          "grid h-11 w-full auto-cols-fr grid-flow-col sm:inline-flex sm:h-9 sm:w-auto",
          "[&_[role=radio]]:px-4 [&_[role=radio]]:text-sm",
          tone === "success" &&
            "[&_span.bg-primary]:bg-status-success [&_[aria-checked=true]]:text-status-success-foreground",
          tone === "error" &&
            "[&_span.bg-primary]:bg-status-error [&_[aria-checked=true]]:text-status-error-foreground",
        )}
      />
    </div>
  );
}

export function SegmentLabel({
  icon,
  text,
  keyName,
  checked,
  showKeys,
}: {
  icon?: ReactNode;
  text: string;
  keyName?: string;
  checked: boolean;
  showKeys: boolean;
}) {
  return (
    <>
      {icon}
      <span className="truncate">{text}</span>
      {showKeys && keyName ? (
        <KeyHint tone={checked ? "inverted" : "default"} className="ml-1">
          {keyName}
        </KeyHint>
      ) : null}
    </>
  );
}

/**
 * Option chips (few, short) or option rows (with descriptions), single or
 * multi. `layout="grid"` puts many short options (no descriptions) in a
 * compact grid of equal tiles instead of full-width rows.
 */
export function OptionChoices({
  question,
  options,
  selected,
  multi,
  onToggle,
  cursor,
  showKeys,
  disabled,
  layout = "auto",
}: {
  question: ApprovalQuestion;
  options: Options;
  selected: string[];
  multi: boolean;
  onToggle: (value: string) => void;
  cursor: number;
  showKeys: boolean;
  disabled: boolean;
  layout?: "auto" | "grid";
}) {
  const described = options.some((option) => option.description);
  const grid = layout === "grid" && !described;
  const rows = !grid && (described || options.length > 8);
  return (
    <div
      {...(multi
        ? { role: "group", "aria-label": question.label }
        : { role: "radiogroup", "aria-label": question.label })}
      className={cn(
        grid
          ? "grid grid-cols-2 gap-2 sm:grid-cols-3"
          : rows
            ? "flex flex-col gap-1.5"
            : "flex flex-wrap gap-2",
      )}
    >
      {options.map((option, index) => {
        const isSelected = selected.includes(option.value);
        // Past nine choices, Other keeps a key: 0.
        const keyName =
          index < 9 ? String(index + 1) : option.value === otherChoice(question) ? "0" : undefined;
        const highlighted = multi && cursor === index;
        return (
          <button
            key={option.value}
            type="button"
            {...(multi
              ? { role: "checkbox", "aria-checked": isSelected }
              : { role: "radio", "aria-checked": isSelected })}
            aria-keyshortcuts={keyName}
            disabled={disabled}
            onClick={() => onToggle(option.value)}
            className={cn(
              "group/opt relative flex items-center gap-2 border text-left text-sm transition-[background-color,border-color,color,box-shadow,scale] duration-150 ease-snappy outline-none",
              "focus-visible:ring-2 focus-visible:ring-ring/60 disabled:opacity-50 active:scale-[0.97] motion-reduce:active:scale-100",
              rows || grid
                ? "min-h-11 w-full min-w-0 rounded-lg px-3 py-2 sm:min-h-10"
                : "min-h-11 rounded-full px-3.5 py-1.5 sm:min-h-8",
              isSelected
                ? "border-primary/60 bg-primary/10 text-foreground"
                : "border-border bg-background text-muted-foreground hover:border-primary/40 hover:bg-muted/60 hover:text-foreground",
              highlighted && "ring-2 ring-primary/40",
            )}
          >
            <span
              aria-hidden
              className={cn(
                "flex size-4 shrink-0 items-center justify-center border transition-colors",
                multi ? "rounded-[4px]" : "rounded-full",
                isSelected
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-muted-foreground/40",
              )}
            >
              {isSelected ? <Check className="size-3" strokeWidth={3} /> : null}
            </span>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className={cn(WRAP, isSelected && "font-medium")}>{option.label}</span>
              {option.description ? (
                <span className={cn("text-xs text-muted-foreground", WRAP)}>
                  {option.description}
                </span>
              ) : null}
            </span>
            {showKeys && keyName ? <KeyHint className="shrink-0">{keyName}</KeyHint> : null}
          </button>
        );
      })}
    </div>
  );
}

/** The value of a select answer that is not one of its options: the "Other" text. */
function otherValue(question: ApprovalQuestion, values: string[]): string {
  return values.find((v) => !(question.options ?? []).some((o) => o.value === v)) ?? "";
}

/**
 * A select question with `allowOther`: its options plus an "Other" choice.
 * Picking Other (a click, its number key, Space) shows the text field and
 * focuses it; the field stays hidden until then. The text lives here, apart
 * from the checked options, so typing through an option value (`a` on the
 * way to `ap`) never checks that option. `children` renders the choices
 * with Other last. `pickRef` hands the click handler to the page's keys.
 */
function SelectWithOther({
  question,
  value,
  onChange,
  disabled,
  pickRef,
  children,
}: {
  question: ApprovalQuestion;
  value: unknown;
  onChange: (value: unknown) => void;
  disabled: boolean;
  pickRef?: Ref<OptionPicker>;
  children: (options: Options, selected: string[], toggle: (option: string) => void) => ReactNode;
}) {
  const multi = question.type === "multi-select";
  const values = multi
    ? Array.isArray(value)
      ? (value as string[])
      : []
    : typeof value === "string" && value
      ? [value]
      : [];
  const [text, setText] = useState(() => otherValue(question, values));
  // The multi-select entry the text added (null: none, or it repeats a checked option).
  const [added, setAdded] = useState<string | null>(() => otherValue(question, values) || null);
  // The text field shows once Other is picked (or a saved answer has text).
  const [open, setOpen] = useState(() => Boolean(otherValue(question, values)));
  const other = otherChoice(question);
  const input = useRef<HTMLInputElement>(null);
  const focusInput = useRef(false);
  useEffect(() => {
    if (!open || !focusInput.current) return;
    focusInput.current = false;
    input.current?.focus();
  }, [open]);
  const typed = text.trim();
  // A pick from outside (a folded card's key) replaced the typed answer, or
  // took an option on a single-select: Other closes.
  if ((typed && !values.includes(typed)) || (!multi && open && !typed && values.length)) {
    setText("");
    setAdded(null);
    setOpen(false);
  }
  const explicit = !typed
    ? values
    : multi
      ? added === null
        ? values
        : values.filter((_, index) => index !== values.lastIndexOf(added))
      : [];

  const answerFor = (checked: string[], other: string): unknown => {
    if (!multi) return other || (checked[0] ?? "");
    const extra = other && !checked.includes(other) ? other : null;
    setAdded(extra);
    return extra ? [...checked, extra] : checked;
  };
  // A click, a number key and Space all pick through here.
  const pick: OptionPicker = (option) => {
    if (option === other) {
      // Multi-select: a second pick unchecks Other and drops its text.
      if (multi && open) {
        setText("");
        setOpen(false);
        return answerFor(explicit, "");
      }
      focusInput.current = true;
      setOpen(true);
      if (open) input.current?.focus();
      // Single-select: Other replaces the checked option.
      return answerFor(multi ? explicit : [], typed);
    }
    if (!multi) {
      setText("");
      setOpen(false);
      return answerFor([option], "");
    }
    return answerFor(
      explicit.includes(option) ? explicit.filter((v) => v !== option) : [...explicit, option],
      typed,
    );
  };
  useImperativeHandle(pickRef, () => pick);

  return (
    <div className="flex flex-col gap-2">
      {children(
        choiceOptions(question),
        open && other !== undefined ? [...explicit, other] : explicit,
        (option) => onChange(pick(option)),
      )}
      {open ? (
        <Input
          ref={input}
          value={text}
          disabled={disabled}
          placeholder="Add your answer"
          aria-label={`${question.label}: other answer`}
          className="h-11 text-base sm:h-9 sm:text-sm"
          onChange={(event) => {
            setText(event.target.value);
            onChange(answerFor(multi ? explicit : [], event.target.value.trim()));
          }}
        />
      ) : null}
    </div>
  );
}

export function QuestionField({
  question,
  value,
  onChange,
  disabled,
  cursor,
  showKeys,
  onSubmitShortcut,
  configState,
  pickRef,
}: {
  question: ApprovalQuestion;
  value: unknown;
  onChange: (value: unknown) => void;
  /** Receives a select's pick handler, for the page's number keys and Space (`useOptionPickers`). */
  pickRef?: Ref<OptionPicker>;
  /** Live state of a config question's key (from `request.configState`). */
  configState?: ApprovalConfigState;
  disabled: boolean;
  /** Multi-select highlight for Space (−1: none). */
  cursor: number;
  /** Keycaps on this card (the keyboard-focused one, fine pointers only). */
  showKeys: boolean;
  onSubmitShortcut?: () => void;
}) {
  switch (question.type) {
    case "approval": {
      const approved = (value as { approved?: unknown } | undefined)?.approved;
      const current = approved === true ? "approve" : approved === false ? "reject" : null;
      return (
        <DecisionSegments
          label={question.label}
          value={current}
          onValueChange={(next) => onChange({ approved: next === "approve" })}
          keys={["A", "R"]}
          tone={current === "approve" ? "success" : current === "reject" ? "error" : null}
          disabled={disabled}
          options={[
            {
              value: "approve",
              label: (
                <SegmentLabel
                  icon={<CircleCheck />}
                  text="Approve"
                  keyName="A"
                  checked={current === "approve"}
                  showKeys={showKeys}
                />
              ),
            },
            {
              value: "reject",
              label: (
                <SegmentLabel
                  icon={<CircleX />}
                  text="Reject"
                  keyName="R"
                  checked={current === "reject"}
                  showKeys={showKeys}
                />
              ),
            },
          ]}
        />
      );
    }

    case "boolean": {
      const current = value === true ? "yes" : value === false ? "no" : null;
      return (
        <DecisionSegments
          label={question.label}
          value={current}
          onValueChange={(next) => onChange(next === "yes")}
          keys={["1", "2"]}
          tone={null}
          disabled={disabled}
          options={[
            {
              value: "yes",
              label: (
                <SegmentLabel
                  text="Yes"
                  keyName="1"
                  checked={current === "yes"}
                  showKeys={showKeys}
                />
              ),
            },
            {
              value: "no",
              label: (
                <SegmentLabel
                  text="No"
                  keyName="2"
                  checked={current === "no"}
                  showKeys={showKeys}
                />
              ),
            },
          ]}
        />
      );
    }

    case "single-select": {
      const current = typeof value === "string" && value ? value : null;
      const choices = (options: Options, selected: string[], pick: (option: string) => void) => {
        const picked = selected[0] ?? null;
        return usesSegmented(question) ? (
          <DecisionSegments
            label={question.label}
            value={picked}
            onValueChange={pick}
            keys={options.map((_, index) => String(index + 1))}
            tone={null}
            disabled={disabled}
            options={options.map((option, index) => ({
              value: option.value,
              label: (
                <SegmentLabel
                  text={option.label}
                  keyName={String(index + 1)}
                  checked={picked === option.value}
                  showKeys={showKeys}
                />
              ),
            }))}
          />
        ) : (
          <OptionChoices
            question={question}
            options={options}
            selected={selected}
            multi={false}
            onToggle={pick}
            cursor={cursor}
            showKeys={showKeys}
            disabled={disabled}
          />
        );
      };
      if (!question.allowOther)
        return choices(question.options ?? [], current ? [current] : [], onChange);
      return (
        <SelectWithOther
          question={question}
          value={value}
          onChange={onChange}
          disabled={disabled}
          pickRef={pickRef}
        >
          {choices}
        </SelectWithOther>
      );
    }

    case "multi-select": {
      const choices = (options: Options, selected: string[], toggle: (option: string) => void) => (
        <OptionChoices
          question={question}
          options={options}
          selected={selected}
          multi
          onToggle={toggle}
          cursor={cursor}
          showKeys={showKeys}
          disabled={disabled}
        />
      );
      if (question.allowOther) {
        return (
          <SelectWithOther
            question={question}
            value={value}
            onChange={onChange}
            disabled={disabled}
            pickRef={pickRef}
          >
            {choices}
          </SelectWithOther>
        );
      }
      const selected = Array.isArray(value) ? (value as string[]) : [];
      return choices(question.options ?? [], selected, (next) =>
        onChange(pickedAnswer(question, value, next)),
      );
    }

    case "text": {
      const common = {
        placeholder: question.placeholder || "Type your answer…",
        value: typeof value === "string" ? value : "",
        maxLength: question.maxLength,
        disabled,
        "aria-label": question.label,
        "aria-keyshortcuts": onSubmitShortcut ? "Control+Enter Meta+Enter" : undefined,
        className: "text-base sm:text-sm",
      };
      return (
        <div className="flex flex-col gap-1">
          {question.multiline ? (
            <Textarea
              {...common}
              rows={3}
              className={cn(common.className, "min-h-20 resize-y")}
              onChange={(event) => onChange(event.target.value)}
            />
          ) : (
            <Input
              {...common}
              className={cn(common.className, "h-11 sm:h-9")}
              onChange={(event) => onChange(event.target.value)}
            />
          )}
          {showKeys ? (
            <span className="hidden items-center gap-1 text-meta text-muted-foreground [@media(hover:hover)_and_(pointer:fine)]:flex">
              <KeyHint>Esc</KeyHint> leaves the field
              <KeyHint className="ml-2">{MOD}</KeyHint>
              <KeyHint>↵</KeyHint> submits
            </span>
          ) : null}
        </div>
      );
    }

    case "config":
      return (
        <ConfigQuestionField
          question={question}
          state={configState}
          value={value}
          onChange={onChange}
          disabled={disabled}
          showKeys={showKeys}
          onSubmitShortcut={onSubmitShortcut}
        />
      );

    default:
      return <span className="text-sm text-muted-foreground">Unsupported question type</span>;
  }
}
