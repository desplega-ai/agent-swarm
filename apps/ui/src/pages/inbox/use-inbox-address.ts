import { useEffect, useRef } from "react";
import { useLocation, useNavigate, useNavigationType, useSearchParams } from "react-router-dom";
import { useStableHandler } from "@/hooks/use-stable-handler";

/**
 * What an address names: `/inbox?item=<id>&tab=<tab>&filter=<filter>`. Without a tab, the panel is
 * closed.
 */
export interface InboxLink {
  item: string | null;
  tab: string | null;
  filter: string | null;
}

const PARAMS = ["item", "tab", "filter"] as const;

/** Marks the step that an open panel is on a phone, so that its x goes back too. */
type StepState = { inboxPanel?: boolean } | null;

/** What the address of this page names. */
export function useInboxLink(): InboxLink {
  const [params] = useSearchParams();
  const item = params.get("item");
  return { item, tab: item && params.get("tab"), filter: params.get("filter") };
}

/**
 * Writes the open item, its tab and the filter to the address, so that a link, a reload and Back
 * open the same view. `view` is null while the page does not know it yet. `onLink` runs when the
 * person goes to another address of this page.
 */
export function useInboxAddress(
  view: InboxLink | null,
  onLink: (link: InboxLink) => void,
  /** The panel covers the page: Back closes it, and stays in the inbox. */
  covers: boolean,
) {
  const [params, setParams] = useSearchParams();
  const { key, pathname, state } = useLocation();
  const type = useNavigationType();
  const navigate = useNavigate();
  const link = useInboxLink();
  const isStep = (state as StepState)?.inboxPanel === true;
  /** Our own step is on its way: the address is not there yet. */
  const stepping = useRef<"open" | "close" | null>(null);

  const write = useStableHandler(() => {
    // Another page loads already.
    if (!view || stepping.current || window.location.pathname !== pathname) return;
    const next = new URLSearchParams(params);
    for (const name of PARAMS) {
      const value = view[name];
      if (value) next.set(name, value);
      else next.delete(name);
    }
    if (next.toString() === params.toString()) return;
    if (isStep && !view.tab) {
      stepping.current = "close";
      void navigate(-1);
    } else if (covers && view.tab && !params.has("tab")) {
      stepping.current = "open";
      setParams(next, { state: { inboxPanel: true } satisfies StepState });
    } else setParams(next, { replace: true, state });
  });

  const seen = useRef({ key, isStep });
  const arrive = useStableHandler((leftStep: boolean) => {
    // A replaced address is our own.
    const isOwn = stepping.current !== null || type === "REPLACE";
    stepping.current = null;
    // The view can be further than our own step.
    if (isOwn) write();
    // Back from the open panel only closes it. The address can name a question that is over.
    else onLink(leftStep && view ? { ...link, item: view.item } : link);
  });
  useEffect(() => {
    const before = seen.current;
    if (before.key === key) return;
    seen.current = { key, isStep };
    arrive(before.isStep);
  }, [key, isStep, arrive]);

  // Back can come before the page shows our step. The router then says nothing: the address is the
  // same as before.
  const onBack = useStableHandler(() => {
    if (stepping.current !== "open" || !view) return;
    stepping.current = null;
    onLink({ ...link, item: view.item });
  });
  useEffect(() => {
    window.addEventListener("popstate", onBack);
    return () => window.removeEventListener("popstate", onBack);
  }, [onBack]);

  const [ready, item, tab, filter] = [view !== null, view?.item, view?.tab, view?.filter];
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new view writes the address.
  useEffect(() => {
    if (ready) write();
  }, [ready, item, tab, filter, write]);
}
