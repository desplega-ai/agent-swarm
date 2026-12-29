/**
 * The side panel of the inbox: the details of the open item, and a tab for each session, file and
 * page that the person looks into. A sheet on a phone.
 */

import { ArrowLeft, ArrowUpRight, Info, Maximize2, MessageSquare, X } from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Link } from "react-router-dom";
import { useInboxStory } from "@/api/hooks/use-inbox";
import { useSession } from "@/api/hooks/use-sessions";
import type { InboxItem, InboxThing } from "@/api/types";
import { ConnectCard } from "@/components/comb/connect-card";
import { LinkPreviewContent } from "@/components/link-preview/link-preview-panel";
import { LinkPreviewOpener } from "@/components/link-preview/link-preview-state";
import { SessionConversation } from "@/components/sessions/session-conversation";
import { SessionPresenceProvider } from "@/components/sessions/session-presence";
import { useMarkReadOnOpen } from "@/components/sessions-v2/pane/use-mark-read-on-open";
import { wakePhrase } from "@/components/sessions-v2/sidebar/snooze-times";
import {
  AssetTab,
  useAssetTabLabel,
  useAssetTabTarget,
} from "@/components/sessions-v2/tabs/asset-tab";
import { AnimatedReveal } from "@/components/shared/animated-reveal";
import { useSwarmLinkOrigins } from "@/components/shared/markdown-link-chip";
import { useKeyboardShortcuts } from "@/components/shared/questions/keyboard";
import { RelativeTime } from "@/components/shared/relative-time";
import { ResizeHandle } from "@/components/shared/resize-handle";
import { StatusBadge } from "@/components/shared/status-badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useOptionalAgentFs } from "@/contexts/agent-fs-context";
import { useKeyboardViewport } from "@/hooks/use-keyboard-viewport";
import { useIsPhone } from "@/hooks/use-mobile";
import { isTypingTarget, OPEN_OVERLAY, overlayBlocks } from "@/lib/approval-shortcuts";
import { askerOf, hasTime, shelfOf, sourceOf, thingOf, timeLabel } from "@/lib/inbox-names";
import {
  assetTabId,
  assetTabTarget,
  type LinkPreviewTarget,
  linkPreviewOpenHref,
  linkPreviewTarget,
} from "@/lib/link-preview";
import { sessionChipStatus } from "@/lib/session-status";
import { isAssetTab, latestTask } from "@/lib/sessions-v2";
import { useCanSee } from "@/lib/use-can";
import { cn, sessionDisplayTitle } from "@/lib/utils";
import { LANES } from "./inbox-header";
import { SHELVES } from "./inbox-list";
import { MainLink, pathOf, SourceMark, sourceLabel, ThingChip } from "./inbox-source";
import { DETAILS, type InboxPanel, type PanelFocus } from "./use-inbox-panel";

const WIDTH_KEY = "inbox:panel-width";
const WIDTH = { min: 320, start: 400, step: 32 };
/** The item keeps this much room next to the panel. */
const ITEM_MIN = 440;

/**
 * What has a tab here for this person. Without agent-fs there is no file tab, and a role that
 * does not see Sessions or Pages gets no tab for them.
 */
export function useTabRules() {
  const origins = useSwarmLinkOrigins();
  // A browser that has no key yet gets it in the file tab.
  const files = (useOptionalAgentFs()?.state ?? "disabled") !== "disabled";
  const sessions = useCanSee("sessions");
  const pages = useCanSee("pages");
  const canShow = (tab: string) => {
    if (tab === DETAILS) return true;
    const kind = isAssetTab(tab) ? assetTabTarget(tab, origins)?.kind : "task";
    return (
      (kind === "task" && sessions) || (kind === "page" && pages) || (kind === "file" && files)
    );
  };
  /** The tab of a link. Null when it has none. A review of a file goes to `session`. */
  const tabOfLink = (target: LinkPreviewTarget, session: string | undefined) => {
    // One tab for a file or a page, however the link to it is written.
    const href = linkPreviewOpenHref(target, { connected: true });
    const tab = assetTabId(target.kind === "task" ? target : { ...target, href }, session);
    return canShow(tab) ? tab : null;
  };
  return {
    canShow,
    tabOfLink,
    /** The same for a thing. */
    tabOf: (thing: Pick<InboxThing, "kind" | "ref">, session: string | undefined) => {
      if (thing.kind === "task") return sessions ? thing.ref : null;
      const target = linkPreviewTarget(pathOf(thing), origins);
      return target && tabOfLink(target, session);
    },
  };
}

interface PanelProps {
  panel: InboxPanel;
  item: InboxItem;
  userId: string;
  /** A click on a link to a file or a page. `from` is the tab with the link. */
  onLink: (target: LinkPreviewTarget, from: string) => void;
  /** A follow-up went to the session. */
  onFollowedUp: (rootId: string) => void;
}

export function SidePanel({
  open,
  frame,
  ...props
}: PanelProps & { open: boolean; frame: number }) {
  const { inline, close, giveBack } = props.panel;
  const id = useId();
  const keyboard = useKeyboardViewport();
  // On its way out, the panel still shows the item it had.
  const item = useRef(props.item);
  if (open) item.current = props.item;
  const body = <PanelBody {...props} item={item.current} />;
  const [stored, setStored] = useState(
    () => Number(localStorage.getItem(WIDTH_KEY)) || WIDTH.start,
  );
  const max = Math.max(Math.floor(frame) - ITEM_MIN, WIDTH.min);
  const clamp = (width: number) => Math.round(Math.min(Math.max(width, WIDTH.min), max));
  // A text field keeps its Escape. The composer of a session closes the panel itself.
  useKeyboardShortcuts(
    (event, { overlayOpen }) =>
      event.key === "Escape" &&
      !event.defaultPrevented &&
      !overlayOpen &&
      !isTypingTarget(event.target)
        ? close
        : null,
    (run) => {
      run();
      return true;
    },
    open && inline,
  );
  return (
    <>
      <AnimatedReveal open={open && inline} axis="x" className="flex min-h-0 shrink-0">
        <aside
          id={id}
          aria-label="Side panel"
          data-inbox-panel=""
          style={{ width: clamp(stored) }}
          className="relative flex min-h-0 shrink-0 flex-col border-l bg-background"
        >
          <ResizeHandle
            edge="left"
            width={clamp(stored)}
            min={WIDTH.min}
            max={max}
            defaultWidth={WIDTH.start}
            step={WIDTH.step}
            onResize={(width, save) => {
              setStored(clamp(width));
              if (save) localStorage.setItem(WIDTH_KEY, String(clamp(width)));
            }}
            label="Resize the side panel"
            controls={id}
            // The reveal cuts what is outside the panel.
            className="left-0 after:left-0"
          />
          {body}
        </aside>
      </AnimatedReveal>
      <Sheet open={open && !inline} onOpenChange={(next) => !next && close()}>
        <SheetContent
          showCloseButton={false}
          aria-describedby={undefined}
          data-inbox-panel=""
          data-shows-previews=""
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            giveBack();
          }}
          // Its tabs and its composer both stay in view over the keyboard. `after:`: its fill goes on
          // under the bar that iOS puts over the keys.
          style={keyboard ? { ...keyboard, bottom: "auto" } : undefined}
          className="w-full gap-0 border-l-0 p-0 pb-[env(safe-area-inset-bottom)] after:pointer-events-none after:absolute after:inset-x-0 after:top-full after:h-screen after:bg-background sm:max-w-md sm:border-l"
        >
          <SheetTitle className="sr-only">Side panel</SheetTitle>
          {body}
        </SheetContent>
      </Sheet>
    </>
  );
}

function PanelBody({ panel, item, userId, onLink, onFollowedUp }: PanelProps) {
  const { canShow } = useTabRules();
  const phone = useIsPhone();
  const root = useRef<HTMLDivElement | null>(null);
  const body = useId();
  const mine = panel.of(item.seeds);
  const tabs = mine.tabs.filter(canShow);
  const active = tabs.includes(mine.active) ? mine.active : (tabs[0] ?? DETAILS);
  const idOf = (tab: string) => `${body}-${tabs.indexOf(tab)}`;
  const { dropFocus } = panel;
  const focus = panel.focusOf(item.seeds);
  const shown = useRef(item.id);
  useEffect(() => {
    if (shown.current !== item.id) dropFocus();
    shown.current = item.id;
  }, [item.id, dropFocus]);
  useEffect(() => {
    if (focus && !focus.write)
      root.current
        ?.querySelector<HTMLElement>("[role=tab][aria-selected=true]")
        ?.focus({ preventScroll: true });
  }, [focus]);

  const onKeyDown = (event: KeyboardEvent) => {
    const { key } = event;
    const all = [...(root.current?.querySelectorAll<HTMLElement>("[role=tab]") ?? [])];
    const at = all.indexOf(document.activeElement as HTMLElement);
    if (at < 0) return;
    if (key === "Delete" || key === "Backspace") {
      // On the page, Backspace is Discard.
      event.preventDefault();
      panel.closeTab(mine, tabs[at] ?? active);
    } else if (key === "ArrowRight") all[(at + 1) % all.length]?.focus();
    else if (key === "ArrowLeft") all.at(at - 1)?.focus();
  };
  const leave = (
    <Button
      size="icon-sm"
      variant="ghost"
      aria-label={phone ? "Back to the inbox" : "Close the panel"}
      aria-keyshortcuts="Escape"
      className={phone ? "size-11" : "mr-2 ml-auto"}
      onClick={panel.close}
    >
      {phone ? <ArrowLeft /> : <X />}
    </Button>
  );
  return (
    <div ref={root} className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-11 shrink-0 items-center border-b bg-surface">
        {phone ? leave : null}
        <div
          role="presentation"
          onKeyDown={onKeyDown}
          className="flex min-w-0 overflow-x-auto [scrollbar-width:none]"
        >
          {/* It owns the tabs, and not the close buttons next to them. */}
          <div role="tablist" aria-label="Open things" aria-owns={tabs.map(idOf).join(" ")} />
          {tabs.map((tab) => (
            <Tab
              key={tab}
              id={idOf(tab)}
              tab={tab}
              active={tab === active}
              controls={body}
              onSelect={() => panel.show(item.seeds, tab, null)}
              onClose={() => panel.closeTab(mine, tab)}
              // On a phone, Back is enough for one thing.
              hasClose={!phone || tabs.length > 2}
            />
          ))}
        </div>
        {phone ? null : leave}
      </div>
      {/* A new tab fades in. The strip over it stays still. */}
      <div
        key={active}
        id={body}
        role="tabpanel"
        aria-label={active === DETAILS ? "Details" : isAssetTab(active) ? "Preview" : "Session"}
        className="flex min-h-0 flex-1 animate-in flex-col duration-150 fade-in-0 motion-reduce:animate-none"
      >
        <LinkPreviewOpener open={(target) => onLink(target, active)}>
          {active === DETAILS ? (
            <Details item={item} userId={userId} />
          ) : isAssetTab(active) ? (
            <Asset tab={active} inline={panel.inline} />
          ) : (
            <Session
              rootId={active}
              focus={focus?.write ? focus : null}
              bar={!panel.inline}
              onClose={panel.close}
              onFollowedUp={onFollowedUp}
            />
          )}
        </LinkPreviewOpener>
      </div>
    </div>
  );
}

function useTabLabel(tab: string) {
  const asset = useAssetTabLabel(tab);
  const { data } = useSession(asset || tab === DETAILS ? undefined : tab, { poll: "off" });
  if (tab === DETAILS) return { title: "Details", icon: Info };
  return asset ?? { title: data ? sessionDisplayTitle(data.root) : "Session", icon: MessageSquare };
}

function Tab({
  id,
  tab,
  active,
  controls,
  onSelect,
  onClose,
  hasClose,
}: {
  id: string;
  tab: string;
  active: boolean;
  controls: string;
  onSelect: () => void;
  onClose: () => void;
  /** It shows an x. */
  hasClose: boolean;
}) {
  const { title, icon: Icon } = useTabLabel(tab);
  const ref = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const [strip, own] = [ref.current?.parentElement, ref.current];
    if (!active || !strip || !own) return;
    // The open tab stays in view: its title comes late, and the panel can get narrow.
    const observer = new ResizeObserver(() => {
      // Not `scrollIntoView`: it would also move the page around the panel while that opens.
      const left = own.offsetLeft - strip.offsetLeft;
      strip.scrollLeft = Math.max(
        Math.min(strip.scrollLeft, left),
        left + own.offsetWidth - strip.clientWidth,
      );
    });
    observer.observe(strip);
    observer.observe(own);
    return () => observer.disconnect();
  }, [active]);
  return (
    <div
      ref={ref}
      role="presentation"
      // A middle click closes, as in a browser. The press must not start autoscroll.
      onMouseDown={(event) => event.button === 1 && event.preventDefault()}
      // On Linux, the release would paste into the text that has the focus.
      onMouseUp={(event) => event.button === 1 && event.preventDefault()}
      onAuxClick={(event) => event.button === 1 && onClose()}
      className={cn(
        "group/tab relative flex h-11 max-w-48 min-w-0 shrink-0 items-center border-r border-border-subtle text-sm",
        active ? "bg-background" : "text-muted-foreground hover:text-foreground",
      )}
    >
      <button
        id={id}
        type="button"
        role="tab"
        aria-selected={active}
        aria-controls={active ? controls : undefined}
        aria-keyshortcuts="Delete"
        tabIndex={active ? 0 : -1}
        onClick={onSelect}
        className={cn(
          "flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2 pr-1 pl-3 outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset",
          !hasClose && "pr-3",
        )}
      >
        <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <span className="truncate">{title}</span>
      </button>
      <Button
        size="icon-xs"
        variant="ghost"
        tabIndex={-1}
        aria-label={`Close ${title}`}
        onClick={onClose}
        className={cn(
          "mr-1.5 max-md:mr-0 max-md:size-11",
          !active && "opacity-0 group-hover/tab:opacity-100 pointer-coarse:opacity-100",
          !hasClose && "hidden",
        )}
      >
        <X />
      </Button>
      {active ? (
        <span aria-hidden className="absolute inset-x-0 top-0 h-0.5 bg-foreground" />
      ) : null}
    </div>
  );
}

/** The session as Sessions shows it. To open it here marks it as read. */
function Session({
  rootId,
  focus,
  bar,
  onClose,
  onFollowedUp,
}: {
  rootId: string;
  /** Reply: the composer takes the focus. */
  focus: PanelFocus | null;
  /** The composer of a phone. */
  bar: boolean;
  onClose: () => void;
  onFollowedUp: (rootId: string) => void;
}) {
  // The conversation reads it again and again: the head has the same answer.
  const { data, isFetchedAfterMount } = useSession(rootId, { poll: "off" });
  // The read from before can be older than Done, and a thing that gets "read" leaves Done.
  useMarkReadOnOpen(isFetchedAfterMount ? data : undefined);
  const root = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    // The tab was open already.
    if (focus) root.current?.querySelector<HTMLElement>(":is([role=textbox], textarea)")?.focus();
  }, [focus]);
  const followedUp = useCallback(() => onFollowedUp(rootId), [onFollowedUp, rootId]);
  /** Escape closes the panel. The editor would take the key, but its open list goes first. */
  const leave = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
    const { target } = event;
    if (!(target as HTMLElement).isContentEditable) return;
    if (overlayBlocks([...document.querySelectorAll(OPEN_OVERLAY)], root.current, target)) return;
    event.preventDefault();
    event.stopPropagation();
    onClose();
  };
  return (
    <SessionPresenceProvider rootTaskId={rootId} enabled={!!data}>
      <div
        ref={root}
        role="presentation"
        onKeyDownCapture={leave}
        className="@container/pane flex min-h-0 flex-1 flex-col"
      >
        <div className="flex h-11 shrink-0 items-center gap-2 border-b pr-2 pl-3 text-sm">
          <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
            <MessageSquare aria-hidden className="size-4" />
          </span>
          <h2 className="min-w-0 flex-1 truncate font-medium">
            {data ? sessionDisplayTitle(data.root) : null}
          </h2>
          {data ? <StatusBadge status={sessionChipStatus(latestTask(data).status)} /> : null}
          <Tooltip>
            <TooltipTrigger asChild>
              <Button asChild size="icon-sm" variant="ghost" className="max-md:size-11">
                <Link to={`/sessions/${rootId}`} aria-label="Open in Sessions">
                  <ArrowUpRight />
                </Link>
              </Button>
            </TooltipTrigger>
            <TooltipContent>Open in Sessions</TooltipContent>
          </Tooltip>
        </div>
        <SessionConversation
          rootTaskId={rootId}
          scrollClassName="px-4 py-4"
          composer={bar ? PHONE_COMPOSER : undefined}
          autoFocus={focus !== null}
          onFollowedUp={followedUp}
        />
      </div>
    </SessionPresenceProvider>
  );
}

const PHONE_COMPOSER = { bar: true, className: "px-3 pt-2 pb-2" };

/** A file or a page. A file also opens large, with the same content. */
function Asset({ tab, inline }: { tab: string; inline: boolean }) {
  const target = useAssetTabTarget(tab);
  const files = useOptionalAgentFs()?.state;
  const [large, setLarge] = useState(false);
  if (target?.kind === "file" && files === "loading") return null;
  if (target?.kind === "file" && (files === "needs-connect" || files === "invalid-key")) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        <ConnectCard />
      </div>
    );
  }
  if (!inline) {
    return (
      // A thumb needs more room than the small buttons of the preview have.
      <div className="flex min-h-0 flex-1 flex-col [&_:is(a,button).size-8]:size-11">
        <AssetTab tab={tab} />
      </div>
    );
  }
  if (target?.kind !== "file") return <AssetTab tab={tab} />;
  return (
    <Dialog open={large} onOpenChange={setLarge}>
      <AssetTab
        tab={tab}
        action={
          <Tooltip>
            <TooltipTrigger asChild>
              <DialogTrigger asChild>
                <Button size="icon" variant="ghost" className="size-8" aria-label="Open large">
                  <Maximize2 />
                </Button>
              </DialogTrigger>
            </TooltipTrigger>
            <TooltipContent side="bottom">Open large</TooltipContent>
          </Tooltip>
        }
      />
      <DialogContent
        showCloseButton={false}
        aria-describedby={undefined}
        className="flex h-[calc(100dvh-2.5rem)] w-[calc(100vw-2.5rem)] max-w-[90rem] flex-col gap-0 overflow-hidden p-0 sm:max-w-[90rem]"
      >
        <DialogTitle className="sr-only">{target.name}</DialogTitle>
        <LinkPreviewContent target={target} onClose={() => setLarge(false)} />
      </DialogContent>
    </Dialog>
  );
}

/** What the item is about, who takes part, when, and the things around it. */
function Details({ item, userId }: { item: InboxItem; userId: string }) {
  // The timeline of the item reads it again and again.
  const { data: story } = useInboxStory(userId, item, null);
  const people = [...new Set((story?.events ?? []).flatMap(({ who }) => who ?? []))];
  const others = people.filter((who) => who !== item.agent?.name);
  const first = story?.eventsTruncated ? undefined : story?.events[0];
  const { asker, endsAt } = item;
  const byWorkflow = asker?.kind === "workflow";
  const workflow = byWorkflow && askerOf(item);
  const source = byWorkflow ? "workflow" : sourceOf(item);
  const facts: [string, ReactNode][] = [
    [
      "From",
      <span key="from" className="flex items-center gap-1.5">
        <SourceMark source={source} />
        {workflow ? <MainLink thing={workflow} /> : sourceLabel(source)}
      </span>,
    ],
  ];
  if (asker?.kind === "agent" && asker.name) facts.push(["Asked by", asker.name]);
  if (item.agent) facts.push(["Agent", item.agent.name]);
  if (others.length > 0) facts.push(["With", others.join(", ")]);
  if (first) facts.push(["Started", <RelativeTime key="started" at={first.at} />]);
  if (hasTime(item)) facts.push([timeLabel(item), <RelativeTime key="at" at={item.at} />]);
  if (endsAt)
    facts.push([
      "Ends",
      <RelativeTime key="ends" at={endsAt} label="Ends">
        {wakePhrase(endsAt, new Date())}
      </RelativeTime>,
    ]);
  const thing = thingOf(item);
  const things = [...(thing ? [thing] : []), ...(story?.things ?? [])];
  const row = "flex h-8 items-center gap-2 rounded-md px-2 text-sm max-md:h-11";
  return (
    <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:auto]">
      <section aria-label="Facts" className="flex flex-col gap-4 p-4">
        <p className="text-sm font-medium">
          {(LANES.find(({ id }) => id === item.lane) ?? SHELVES[shelfOf(item)]).label}
        </p>
        <dl className="grid grid-cols-[5.5rem_minmax(0,1fr)] gap-x-3 gap-y-2 text-sm">
          {facts.map(([name, value]) => (
            <div key={name} className="contents">
              <dt className="text-muted-foreground">{name}</dt>
              <dd className="min-w-0 wrap-anywhere">{value}</dd>
            </div>
          ))}
        </dl>
      </section>
      {story && story.sessions.length > 0 ? (
        <Group title={story.sessions.length > 1 ? "Sessions" : "Session"}>
          {story.sessions.map(({ rootId, title, status, at }) => (
            <li key={rootId}>
              <ThingChip
                thing={{ kind: "task", ref: rootId, title, url: null, state: null }}
                className={row}
              >
                <span className="ml-auto flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
                  <StatusBadge status={sessionChipStatus(status)} />
                  <RelativeTime at={at} focusable={false} />
                </span>
              </ThingChip>
            </li>
          ))}
        </Group>
      ) : null}
      {things.length > 0 ? (
        <Group title="Related">
          {things.map((thing) => (
            <li key={`${thing.kind}:${thing.ref}`}>
              <ThingChip thing={thing} className={row} />
            </li>
          ))}
        </Group>
      ) : null}
    </div>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="border-t px-2 py-4">
      <h2 className="px-2 pb-1 text-sm font-medium">{title}</h2>
      <ul className="flex flex-col">{children}</ul>
    </section>
  );
}
