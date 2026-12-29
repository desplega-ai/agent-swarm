import { useEffect, useRef } from "react";
import { useLocation, useNavigate, useNavigationType, useSearchParams } from "react-router-dom";
import type { InboxTab } from "@/api/types";
import { useStableHandler } from "@/hooks/use-stable-handler";
import { isStackId } from "@/lib/inbox-stacks";

/**
 * What an address names: `/inbox?item=<id>&view=<shelf>&tab=<tab>&filter=<filter>`. Without a view
 * it is the queue, and without a tab the panel is closed.
 */
export interface InboxLink {
  item: string | null;
  view: Exclude<InboxTab, "queue"> | null;
  tab: string | null;
  filter: string | null;
  /** The list is open. Only a step of a phone knows it, and no address. */
  list: boolean;
}

const PARAMS = ["item", "view", "tab", "filter"] as const;
const VIEWS = ["working", "later", "muted", "done"] as const;

/** On a phone, what opens over the queue is a step of its own: Back and its x take it away. */
type StepState = { inboxSteps?: number; inboxList?: boolean } | null;

/** How many things lie over the queue: a thing of another shelf, one of a stack, the panel, the list. */
const depthOf = ({ view, tab, filter, list }: InboxLink) =>
  [view, tab, list, filter && isStackId(filter)].filter(Boolean).length;

/** What the address of this page names. */
export function useInboxLink(): InboxLink {
  const [params] = useSearchParams();
  const { state } = useLocation();
  const item = params.get("item");
  return {
    item,
    view: VIEWS.find((view) => view === params.get("view")) ?? null,
    tab: item && params.get("tab"),
    filter: params.get("filter"),
    list: (state as StepState)?.inboxList === true,
  };
}

/**
 * Writes the view of the page to the address, so that a link, a reload and Back open the same one.
 * `view` is null while the page does not know it yet.
 */
export function useInboxAddress(
  view: InboxLink | null,
  /**
   * The person goes to another address of this page, or back a step. The address of that step can
   * name a question that is over.
   */
  onLink: (link: InboxLink, isBack: boolean) => void,
  /** What opens covers the page: Back closes it, and stays in the inbox. */
  covers: boolean,
) {
  const [params, setParams] = useSearchParams();
  const { key, pathname, state } = useLocation();
  const type = useNavigationType();
  const navigate = useNavigate();
  const link = useInboxLink();
  const steps = (state as StepState)?.inboxSteps ?? 0;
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
    if (next.toString() === params.toString() && view.list === link.list) return;
    const more = depthOf(view) - depthOf(link);
    const step = (inboxSteps: number): StepState => ({ inboxSteps, inboxList: view.list });
    if (more < 0 && steps > 0) {
      stepping.current = "close";
      void navigate(-Math.min(-more, steps));
      // An old thing opens over the list: Back shows the list again.
    } else if (covers && (more > 0 || (view.view && link.list && !view.list))) {
      stepping.current = "open";
      setParams(next, { state: step(steps + 1) });
    } else setParams(next, { replace: true, state: step(steps) });
  });

  const seen = useRef({ key, steps });
  const arrive = useStableHandler((isBack: boolean) => {
    // A replaced address is our own.
    const isOwn = stepping.current !== null || type === "REPLACE";
    stepping.current = null;
    // The view can be further than our own step.
    if (isOwn) write();
    else onLink(link, isBack && view !== null);
  });
  useEffect(() => {
    const before = seen.current;
    if (before.key === key) return;
    seen.current = { key, steps };
    arrive(steps < before.steps);
  }, [key, steps, arrive]);

  // Back can come before the page shows our step. The router then says nothing: the address is the
  // same as before.
  const onPop = useStableHandler(() => {
    if (stepping.current !== "open" || !view) return;
    stepping.current = null;
    onLink(link, true);
  });
  useEffect(() => {
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [onPop]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new view writes the address.
  useEffect(() => {
    write();
  }, [view?.item, view?.view, view?.tab, view?.filter, view?.list, view === null, write]);
}
