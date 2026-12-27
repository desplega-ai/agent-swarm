/**
 * What the side panel shows. Each item keeps its own tabs. The panel is closed at first, and it
 * stays open from one item to the next.
 */

import { useCallback, useRef, useState } from "react";
import type { InboxItem } from "@/api/types";
import { focusQuietly } from "@/components/sessions-v2/pane/quiet-focus";
import { useMediaQuery } from "@/hooks/use-media-query";
import { isTypingTarget } from "@/lib/approval-shortcuts";
import type { InboxLink } from "./use-inbox-address";
import { focusItem } from "./use-inbox-focus";

export const DETAILS = "details";

/** `DETAILS`, the id of a session, or an asset tab of Sessions (a file, a page). */
interface ItemTabs {
  /** A new question of an open session is the same item with a new id: its seeds overlap. */
  seeds: string[];
  tabs: string[];
  active: string;
}

/** Asks the panel to take the focus, for one item. Each open of a tab is a new one. */
export interface PanelFocus {
  seeds: string[];
  write: boolean;
}

export type InboxPanel = ReturnType<typeof useInboxPanel>;

const isOf = (seeds: string[]) => (entry: { seeds: string[] }) =>
  entry.seeds.some((seed) => seeds.includes(seed));

function withTab(before: ItemTabs | undefined, seeds: string[], tab: string): ItemTabs {
  const tabs = before?.tabs ?? [DETAILS];
  return { seeds, tabs: tabs.includes(tab) ? tabs : [...tabs, tab], active: tab };
}

export function useInboxPanel(link: InboxLink | null) {
  /** With less room, the panel is a sheet over the page. */
  const inline = useMediaQuery("(min-width: 1024px)");
  const [open, setOpen] = useState(Boolean(link?.tab));
  const [items, setItems] = useState<ItemTabs[]>(
    link?.item && link.tab ? [withTab(undefined, [link.item], link.tab)] : [],
  );
  const [focus, setFocus] = useState<PanelFocus | null>(null);
  /** What had the focus when the panel opened, or before a new tab took it. */
  const opener = useRef<Element | null>(null);

  const of = (seeds: string[]) =>
    items.find(isOf(seeds)) ?? { seeds, tabs: [DETAILS], active: DETAILS };

  /** The focus goes back to what opened the panel, or to the item when that is gone. */
  const giveBack = () => {
    const from = opener.current;
    opener.current = null;
    if (from instanceof HTMLElement && from.isConnected && from !== document.body)
      // For these, the browser would scroll a tall card to its end.
      focusQuietly(from, { preventScroll: from.matches("[data-inbox-card], [data-sticks] *") });
    else focusItem();
  };
  const show = (seeds: string[], tab: string, focus: PanelFocus | null) => {
    if (!isInPanel(document.activeElement)) opener.current = document.activeElement;
    setItems((all) => [
      ...all.filter((entry) => !isOf(seeds)(entry)),
      withTab(all.find(isOf(seeds)), seeds, tab),
    ]);
    setFocus(focus);
    setOpen(true);
  };
  const close = () => {
    setOpen(false);
    // A sheet gives the focus back when it is gone.
    if (inline && (document.activeElement === document.body || isInPanel(document.activeElement)))
      giveBack();
  };
  return {
    open,
    inline,
    focusOf: (seeds: string[]) => (focus && isOf(seeds)(focus) ? focus : null),
    /** The next item does not take it over, and it does not come back with this one. */
    dropFocus: useCallback(() => setFocus(null), []),
    of,
    show,
    /** Opens a tab from outside the panel or from a link in it: the focus goes with it. */
    openTab: (seeds: string[], tab: string, write = false) => show(seeds, tab, { seeds, write }),
    closeTab: ({ seeds, tabs, active }: ItemTabs, tab: string) => {
      const at = tabs.indexOf(tab);
      const left = tabs.filter((other) => other !== tab);
      const next = left[at] ?? left[at - 1];
      // To close another tab does not take the focus of a text in progress.
      const writes = tab !== active && isTypingTarget(document.activeElement);
      setItems((all) => [
        ...all.filter((entry) => !isOf(seeds)(entry)),
        ...(next ? [{ seeds, tabs: left, active: tab === active ? next : active }] : []),
      ]);
      if (!next) close();
      else if (!writes) setFocus({ seeds, write: false });
    },
    close,
    giveBack,
    /**
     * The person reads or writes something of this item: a session, a file or a page. A sheet
     * covers the item, so it always counts.
     */
    isUsedFor: ({ seeds }: InboxItem) =>
      open && (!inline || of(seeds).tabs.some((tab) => tab !== DETAILS)),
  };
}

export const isInPanel = (element: Element | null) =>
  element?.closest("[data-inbox-panel]") != null;
