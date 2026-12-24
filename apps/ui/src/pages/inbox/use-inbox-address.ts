import { useEffect, useRef } from "react";
import { useLocation, useNavigationType, useSearchParams } from "react-router-dom";
import { useStableHandler } from "@/hooks/use-stable-handler";

/** What an address names: `/inbox?item=<id>&tab=<tab>`. Without a tab, the panel is closed. */
export interface InboxLink {
  item: string;
  tab: string | null;
}

/** The thing that the address of this page names. */
export function useInboxLink(): InboxLink | null {
  const [params] = useSearchParams();
  const item = params.get("item");
  return item ? { item, tab: params.get("tab") || null } : null;
}

/**
 * Writes the open item and its tab to the address, so that a link, a reload and Back open the
 * same view. `view` is null while the page does not know it yet. `onLink` runs when the person
 * goes to another address of this page.
 */
export function useInboxAddress(
  view: Partial<InboxLink> | null,
  onLink: (link: InboxLink | null) => void,
) {
  const [params, setParams] = useSearchParams();
  const { key, pathname } = useLocation();
  const type = useNavigationType();
  const link = useInboxLink();

  const seen = useRef(key);
  const arrive = useStableHandler(() => onLink(link));
  useEffect(() => {
    if (seen.current === key) return;
    seen.current = key;
    // A replaced address is our own.
    if (type !== "REPLACE") arrive();
  }, [key, type, arrive]);

  const write = useStableHandler(() => {
    // Another page loads already.
    if (window.location.pathname !== pathname) return;
    const next = new URLSearchParams(params);
    for (const name of ["item", "tab"] as const) {
      const value = view?.[name];
      if (value) next.set(name, value);
      else next.delete(name);
    }
    if (next.toString() !== params.toString()) setParams(next, { replace: true });
  });
  const [ready, item, tab] = [view !== null, view?.item, view?.tab];
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new view writes the address.
  useEffect(() => {
    if (ready) write();
  }, [ready, item, tab, write]);
}
