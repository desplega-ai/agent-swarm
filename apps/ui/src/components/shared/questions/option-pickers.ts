import { useMemo, useRef } from "react";
import type { ApprovalQuestion } from "@/api/types";

/**
 * The choice value of a select's "Other" answer. It opens the text field and
 * never reaches the answer: the typed text does.
 */
export const OTHER_CHOICE = "agent-swarm:other";

/** Answers an option pick the way a click on that option does, and returns the new value. */
export type OptionPicker = (option: string) => unknown;

/** A pick on a select with no Other field: a single-select takes the option, a multi-select toggles it. */
export function pickedAnswer(question: ApprovalQuestion, value: unknown, option: string): unknown {
  // Without its field (a folded card) Other has nothing to open.
  if (option === OTHER_CHOICE) return value;
  if (question.type !== "multi-select") return option;
  const selected = Array.isArray(value) ? (value as string[]) : [];
  return selected.includes(option) ? selected.filter((v) => v !== option) : [...selected, option];
}

/**
 * Keyboard picks (1–9, Space) for a list of QuestionFields. A select with an
 * Other field registers its click handler through `refFor(id)`, so a key
 * answers exactly as a click does; the Other text lives in that field, not
 * in the value. Any other select falls back to `pickedAnswer`.
 */
export function useOptionPickers() {
  const pickers = useRef(new Map<string, OptionPicker>());
  return useMemo(
    () => ({
      refFor: (id: string) => (picker: OptionPicker | null) => {
        if (picker) pickers.current.set(id, picker);
        else pickers.current.delete(id);
      },
      pick: (question: ApprovalQuestion, value: unknown, option: string): unknown => {
        const picker = pickers.current.get(question.id);
        return picker ? picker(option) : pickedAnswer(question, value, option);
      },
    }),
    [],
  );
}
