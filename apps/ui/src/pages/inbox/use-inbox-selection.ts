import { useRef, useState } from "react";
import type { InboxItem } from "@/api/types";
import { comesBack } from "@/lib/inbox-acts";
import { hasTime, shelfOf } from "@/lib/inbox-names";
import {
  applyRange,
  type CheckState,
  headerCheckState,
  toggleAllVisible,
} from "@/lib/json-render/table-selection";

/** What works now has no act, and a question that ended has none either. */
export const canSelect = (item: InboxItem) => shelfOf(item) === "queue" || comesBack(item);

/** A thing that changes gets another key: the person did not see it like this. */
const keyOf = (item: InboxItem) =>
  [shelfOf(item), item.id, item.lane, item.approval?.id, hasTime(item) && item.at].join(" ");
const keysOf = (items: InboxItem[]) => items.filter(canSelect).map(keyOf);

/**
 * The things that the person selected in the list. A stack stands for its things. Only what is in
 * the list now counts, so what leaves or changes is not selected any more. What an act took and
 * could not do comes back selected.
 */
export function useInboxSelection(inList: InboxItem[], first: InboxItem[]) {
  const [picked, setPicked] = useState(() => keysOf(first));
  /** The button Select: all checkboxes show, also with nothing selected. */
  const [isStarted, setStarted] = useState(false);
  /** Where a range starts: at the last thing that was checked. */
  const anchor = useRef("");
  const order = keysOf(inList);
  const all = new Set(picked);
  const keys = order.filter((key) => all.has(key));
  const selected = new Set(keys);
  return {
    items: inList.filter((item) => selected.has(keyOf(item))),
    isOn: isStarted || keys.length > 0,
    /** Null: nothing of it can be selected. */
    stateOf: (items: InboxItem[]): CheckState | null => {
      const some = keysOf(items);
      return some.length > 0 ? headerCheckState(some, selected) : null;
    },
    start: () => setStarted(true),
    /** All of them on, or off when they are on already. */
    toggle: (items: InboxItem[]) => {
      const some = keysOf(items);
      anchor.current = some.at(-1) ?? anchor.current;
      setPicked(toggleAllVisible(keys, some));
    },
    /** From the last checked thing to these. `from` is where the keys are. */
    addRange: (items: InboxItem[], from: InboxItem[]) => {
      // Its ends can be things that cannot be selected.
      const rows = inList.map(keyOf);
      const start = [anchor.current, ...from.map(keyOf)].find((key) => rows.includes(key)) ?? null;
      anchor.current = keysOf(items).at(-1) ?? anchor.current;
      const range = items.reduce((now, to) => applyRange(now, rows, start, keyOf(to), true), keys);
      setPicked(range.filter((key) => order.includes(key)));
    },
    addAll: () => setPicked(order),
    clear: () => {
      anchor.current = "";
      setStarted(false);
      setPicked([]);
    },
    /** An act took what it takes. The rest stays selected. */
    stop: () => setStarted(false),
  };
}
