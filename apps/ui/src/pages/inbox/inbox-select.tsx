/** Many things of the list at once: the checkboxes, and the bar with the acts. */

import { AlarmClock, Archive, type LucideIcon, Trash2, Undo2, X } from "lucide-react";
import type { ReactNode } from "react";
import { BarButton } from "@/components/sessions-v2/mobile/mobile-bulk-bar";
import { keepTreeFocus } from "@/components/sessions-v2/sidebar/tree-row";
import { KeyHint } from "@/components/shared/questions/keyboard";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import type { ActName, Taken } from "@/lib/inbox-acts";
import type { CheckState } from "@/lib/json-render/table-selection";
import { cn } from "@/lib/utils";

const ACTS: Record<
  ActName,
  { label: string; icon: LucideIcon; shortcut: string; opens?: "menu" | "dialog" }
> = {
  done: { label: "Done", icon: Archive, shortcut: "E" },
  later: { label: "Later", icon: AlarmClock, shortcut: "L", opens: "menu" },
  discard: { label: "Discard", icon: Trash2, shortcut: "Backspace", opens: "dialog" },
  back: { label: "Bring back", icon: Undo2, shortcut: "L" },
};

/** An act shows how many things it takes when these are not `all`. */
function actOf(name: ActName, taken: Taken, all: number) {
  const { length } = taken[name];
  const { label, ...act } = ACTS[name];
  const hasNumber = length > 0 && length !== all;
  return { ...act, name, label: hasNumber ? `${label} ${length}` : label };
}

/** What shows there turns into a checkbox under the pointer, and while the person selects. */
export function SelectBox({
  state,
  selecting,
  onToggle,
  children,
}: {
  /** Null: it cannot be selected. */
  state: CheckState | null;
  selecting: boolean;
  onToggle: (isRange: boolean) => void;
  children?: ReactNode;
}) {
  return (
    <span className="grid size-6 shrink-0 place-items-center">
      {state === null ? null : (
        <Checkbox
          // The keys have X, and the row says whether it is selected.
          tabIndex={-1}
          aria-hidden
          checked={state}
          className={cn(
            "border-muted-foreground/60 bg-background",
            // A press next to it must not open the row.
            "relative after:absolute after:-inset-2",
            // A finger gets the whole row.
            "max-md:pointer-events-none",
            !selecting && "hidden md:group-hover/row:block",
          )}
          onMouseDown={keepTreeFocus}
          onClick={(event) => {
            event.stopPropagation();
            onToggle(event.shiftKey);
          }}
        />
      )}
      <span
        // The name of the row says it.
        aria-hidden
        className={cn(
          "flex",
          state !== null && (selecting ? "hidden" : "md:group-hover/row:hidden"),
        )}
      >
        {children}
      </span>
    </span>
  );
}

interface SelectBarProps {
  /** What each act can take of the list. The others are not there. */
  offered: Taken;
  taken: Taken;
  count: number;
  /** `from` is the button. */
  onAct: (name: ActName, from?: Element) => void;
  onClear: () => void;
}

const actsOf = ({ offered, taken, count }: SelectBarProps) =>
  (["done", "later", "discard", "back"] as const)
    // Done keeps its place when only questions are left: no other button moves under the finger.
    .filter((name) => offered[name === "done" ? "later" : name].length > 0)
    .map((name) => ({
      ...actOf(name, taken, count),
      disabled: taken[name].length === 0,
      // A search finds things for both.
      hasKey: name !== "back" || taken.later.length === 0,
    }));

/** It takes the place of the top row of the list. A phone has the acts at the bottom. */
export function SelectBar({
  hasLanes,
  onAll,
  ...props
}: SelectBarProps & {
  /** Their checkboxes take all things too. */
  hasLanes: boolean;
  /** Not there when everything is selected. */
  onAll: (() => void) | undefined;
}) {
  const { count, onAct, onClear } = props;
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset groups form fields; these are action buttons
    <div
      role="group"
      aria-label="Selection"
      className="absolute inset-x-0 top-0 flex h-12 items-center gap-1 bg-primary/10 px-2 md:rounded-t-xl"
    >
      <output className="min-w-28 px-2 text-sm font-medium tabular-nums">{count} selected</output>
      <span className="contents max-md:hidden">
        {actsOf(props).map(({ name, icon: Icon, label, shortcut, opens, disabled, hasKey }) => (
          <Button
            key={name}
            size="sm"
            variant="ghost"
            aria-haspopup={opens}
            disabled={disabled}
            aria-keyshortcuts={hasKey ? shortcut : undefined}
            onMouseDown={keepTreeFocus}
            onClick={(event) => onAct(name, event.currentTarget)}
          >
            <Icon /> {label} {hasKey ? <KeyHint>{shortcut}</KeyHint> : null}
          </Button>
        ))}
      </span>
      {/* When it goes, no act moves under the pointer. */}
      <span className="ml-auto flex gap-1">
        {onAll ? (
          <Button
            size="sm"
            variant="ghost"
            className={cn("max-md:h-11", hasLanes && "md:hidden")}
            onMouseDown={keepTreeFocus}
            onClick={onAll}
          >
            Select all
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="ghost"
          aria-keyshortcuts="Escape"
          className="max-md:hidden"
          onMouseDown={keepTreeFocus}
          onClick={onClear}
        >
          Clear <KeyHint>Esc</KeyHint>
        </Button>
      </span>
    </div>
  );
}

/** The acts on a phone, under the list. */
export function SelectActs(props: SelectBarProps) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset groups form fields; these are action buttons
    <div role="group" aria-label="Selection" className="flex shrink-0 border-t px-1 md:hidden">
      {actsOf(props).map(({ name, icon, label, disabled }) => (
        <BarButton
          key={name}
          icon={icon}
          label={label}
          disabled={disabled}
          onClick={() => props.onAct(name)}
        />
      ))}
      <BarButton icon={X} label="Cancel" onClick={props.onClear} />
    </div>
  );
}
