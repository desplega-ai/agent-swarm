/**
 * The line that connects everything: what happened, the open item, and what your answer starts.
 * Events in a row on the same thing are one stop, and a stop is one line until you open it.
 */

import { ChevronRight, ChevronsDownUp, ChevronsUpDown } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import type { InboxEvent, InboxItem, InboxStory, InboxThing, InboxVerb } from "@/api/types";
import { AnimatedReveal } from "@/components/shared/animated-reveal";
import { RelativeTime } from "@/components/shared/relative-time";
import { cn } from "@/lib/utils";
import { SourceMark, sourceLabel, ThingLink, ThingText, thingName } from "./inbox-source";
import { useStageFocus } from "./inbox-stage";
import { useInboxPlainText } from "./use-inbox-text";

/** Stops that stay open over the item. */
const SHOWN = 2;
/** The dots of a stop: its newest events. */
const DOTS = 8;

/** `{}` is the thing. */
const VERBS: Record<InboxVerb, string> = {
  started: "started {}",
  wrote: "wrote in {}",
  restarted: "started {} again",
  finished: "finished {}",
  failed: "failed in {}",
  cancelled: "cancelled {}",
  asked: "asked {}",
  answered: "answered {}",
  "timed-out": "nobody answered {}",
  made: "made {}",
  changed: "changed {}",
  deleted: "deleted {}",
  opened: "opened {}",
  ready: "marked {} as ready",
  reopened: "reopened {}",
  closed: "closed {}",
  merged: "merged {}",
  commented: "commented on {}",
  resolved: "resolved a comment on {}",
  approved: "approved {}",
  "changes-requested": "asked for a change in {}",
  "checks-passed": "checks passed on {}",
  "checks-failed": "checks failed on {}",
};

/** A worker finished its part: the session goes on. */
const verbOf = ({ verb, detail }: InboxEvent) =>
  verb === "finished" && detail ? "finished a part of {}" : VERBS[verb];

/** "Merged", or "merged" after a name. */
const sentence = ({ who }: InboxEvent, text: string) =>
  who ? text : text.charAt(0).toUpperCase() + text.slice(1);

const TONE = { good: "bg-status-success-solid", bad: "bg-destructive" } as const;
const toneOf = ({ tone }: InboxEvent) => (tone ? TONE[tone] : "bg-foreground/35");

/** On a phone, a link in a text or a small button has 44 px to tap, and the text keeps its place. */
const TAP_TEXT = "max-md:py-3.5";
const TAP_BOX = "max-md:-my-2.5 max-md:h-11 max-md:leading-11";
const BUTTON =
  "cursor-pointer rounded-sm text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/60";
const LINK =
  "font-medium underline decoration-foreground/30 underline-offset-4 hover:decoration-foreground";

/** One row on the line. `drop` moves the mark down, to the first text line of the card. */
function Row({
  mark,
  first = false,
  last = false,
  into = "past",
  out = "past",
  drop = 0,
  wide = false,
  className,
  children,
  ...props
}: {
  mark: ReactNode;
  first?: boolean;
  last?: boolean;
  into?: "past" | "next";
  out?: "past" | "next";
  drop?: number;
  /** On a phone, the row takes the whole width: the line goes in at its top and out at its bottom. */
  wide?: boolean;
} & React.ComponentProps<"li">) {
  const line = (part: "past" | "next") =>
    cn(
      "absolute left-[11px]",
      part === "next" ? "border-l-2 border-dashed border-foreground/25" : "w-0.5 bg-foreground/25",
    );
  return (
    <li className={cn("relative flex gap-4", !last && "pb-4", className)} {...props}>
      {first ? null : (
        <span aria-hidden className={cn("top-0", line(into))} style={{ height: 12 + drop }} />
      )}
      {last ? null : (
        <span aria-hidden className={cn("bottom-0", line(out))} style={{ top: 12 + drop }} />
      )}
      <span
        className={cn(
          "relative z-[1] flex size-6 shrink-0 items-center justify-center",
          wide && "max-md:hidden",
        )}
        style={{ marginTop: drop }}
      >
        {mark}
      </span>
      <div className="min-w-0 flex-1 self-start">{children}</div>
    </li>
  );
}

/** Where it happened, with the result as a small dot. */
function SourceNode({ event }: { event: InboxEvent }) {
  return (
    <span
      role="img"
      aria-label={sourceLabel(event.source)}
      className="relative flex size-6 items-center justify-center rounded-full border bg-background text-foreground"
    >
      <SourceMark source={event.source} className="size-3" />
      {event.tone ? (
        <span
          aria-hidden
          className={cn(
            "absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border-2 border-background",
            toneOf(event),
          )}
        />
      ) : null}
    </span>
  );
}

/** The open item. It has the accent while it waits. */
const nowNode = (waits: boolean) => (
  <span
    aria-hidden
    className={cn(
      "flex size-5 items-center justify-center rounded-full border-2 bg-background",
      waits ? "border-primary" : "border-foreground/40",
    )}
  >
    <span className={cn("size-2 rounded-full", waits ? "bg-primary" : "bg-foreground/40")} />
  </span>
);
const NEXT_NODE = (
  <span
    aria-hidden
    className="block size-4 rounded-full border-2 border-foreground/30 bg-background"
  />
);

function When({ event, className }: { event: InboxEvent; className?: string }) {
  return (
    <span
      className={cn("shrink-0 text-xs leading-5 text-muted-foreground tabular-nums", className)}
    >
      {event.approximate ? "around " : null}
      <RelativeTime
        at={event.at}
        label={event.approximate ? "Around" : undefined}
        focusable={false}
      />
    </span>
  );
}

function Detail({ event }: { event: InboxEvent }) {
  const detail = useInboxPlainText()(event.detail);
  if (!detail) return null;
  return (
    <span
      className={cn(
        "mt-0.5 line-clamp-2 wrap-anywhere",
        event.tone === "bad" ? "text-status-error-strong" : "text-muted-foreground",
      )}
    >
      {detail}
    </span>
  );
}

/** "Robin merged shop#482". */
function EventText({ event, isOwn }: { event: InboxEvent; isOwn: boolean }) {
  const [before = "", after = ""] = verbOf(event).split("{}");
  return (
    <div className="flex items-baseline gap-3 pt-0.5 text-sm">
      <span className="min-w-0 flex-1 text-pretty wrap-anywhere">
        {event.who ? <span className="font-medium">{event.who} </span> : null}
        {sentence(event, before)}
        <ThingLink thing={event.thing} className={cn(LINK, TAP_TEXT)}>
          {isOwn ? "this session" : thingName(event.thing)}
        </ThingLink>
        {after}
        <Detail event={event} />
      </span>
      <When event={event} />
    </div>
  );
}

/** "Robin merged": under the name of the thing, or next to it. */
function ShortText({ event }: { event: InboxEvent }) {
  return (
    <>
      {event.who ? <span className="font-medium">{event.who} </span> : null}
      {sentence(event, verbOf(event).replace(/ (?:(?:in|of|on) )?\{\}/, ""))}
    </>
  );
}

/** The events of a stop as a small track: red failed, green passed. */
function Track({ events }: { events: InboxEvent[] }) {
  return (
    <span aria-hidden className="flex shrink-0 items-center max-sm:hidden">
      {events.slice(-DOTS).map((event, index) => (
        <span key={event.id} className="flex items-center">
          {index > 0 ? <span className="h-px w-2 bg-foreground/25" /> : null}
          <span className={cn("size-2 rounded-full", toneOf(event))} />
        </span>
      ))}
    </span>
  );
}

interface Stop {
  thing: InboxThing;
  /** At least one, the oldest first. */
  events: [InboxEvent, ...InboxEvent[]];
  /** The one session of the item: the card names it already. */
  isOwn: boolean;
}

function stopsOf(events: InboxEvent[], { seeds }: InboxItem): Stop[] {
  const stops: Stop[] = [];
  const sessions = seeds.filter((seed) => seed.startsWith("task:"));
  for (const event of events) {
    const { thing } = event;
    const before = stops.at(-1);
    if (before?.thing.kind === thing.kind && before.thing.ref === thing.ref) {
      before.events.push(event);
    } else {
      const isOwn = sessions.length === 1 && sessions[0] === `${thing.kind}:${thing.ref}`;
      stops.push({ thing, events: [event], isOwn });
    }
  }
  return stops;
}

function StopRow({
  stop: { thing, events, isOwn },
  first,
  count,
}: {
  stop: Stop;
  first: boolean;
  /** How many events there are, as a text. */
  count: string;
}) {
  const row = useRef<HTMLLIElement | null>(null);
  const [open, setOpen] = useState(false);
  const focus = useStageFocus();
  const last = events.at(-1) ?? events[0];
  return (
    <Row ref={row} first={first} mark={<SourceNode event={last} />} className={FADE_IN}>
      {events.length === 1 ? (
        <EventText event={last} isOwn={isOwn} />
      ) : (
        <>
          <div className="flex min-h-6 items-center gap-3 text-sm">
            <ThingLink thing={thing} className={cn("min-w-0 truncate", LINK, TAP_BOX)}>
              {isOwn ? "This session" : <ThingText thing={thing} />}
            </ThingLink>
            <Track events={events} />
            <button
              type="button"
              aria-expanded={open}
              onClick={() => {
                setOpen(!open);
                // Open: the page goes up to it. Closed: back to the item.
                focus(open ? null : row.current);
              }}
              className={cn("ml-auto flex shrink-0 items-center gap-2", BUTTON, TAP_BOX)}
            >
              {open ? (
                <span>{count} events</span>
              ) : (
                <>
                  <span className="sr-only">{count} events. </span>
                  <span className="max-w-64 truncate @max-xl/item:sr-only">
                    <ShortText event={last} />
                  </span>
                  <When event={last} />
                </>
              )}
              <ChevronRight
                aria-hidden
                className={cn(
                  "size-4 text-muted-foreground transition-transform motion-reduce:transition-none",
                  open && "rotate-90",
                )}
              />
            </button>
          </div>
          <AnimatedReveal open={open}>
            <ul className="flex flex-col gap-2 pt-2">
              {events.map((event) => (
                <li key={event.id} className="flex gap-2.5 text-sm">
                  <span
                    aria-hidden
                    className={cn("mt-1.5 size-2 shrink-0 rounded-full", toneOf(event))}
                  />
                  <span className="min-w-0 flex-1 text-pretty">
                    <ShortText event={event} />
                    <Detail event={event} />
                  </span>
                  <When event={event} className="pr-6" />
                </li>
              ))}
            </ul>
          </AnimatedReveal>
        </>
      )}
    </Row>
  );
}

/** The story comes after the item: it fades in around it. */
const FADE_IN = "animate-in fade-in-0 duration-200 ease-snappy";

export function Timeline({
  item,
  story,
  step,
  children,
}: {
  item: InboxItem;
  /** Not there while it loads. */
  story: InboxStory | undefined;
  /** The step under an item that does not wait. */
  step: string | null;
  /** The card of the open item. */
  children: ReactNode;
}) {
  const [all, setAll] = useState(false);
  /** The first stop that stands open. A new stop does not take it away from the person. */
  const [shownFrom, setShownFrom] = useState<string>();
  const top = useRef<HTMLLIElement | null>(null);
  const focus = useStageFocus();
  const stops = stopsOf(story?.events ?? [], item);
  const kept = stops.findIndex((stop) => stop.events[0].id === shownFrom);
  const split = kept < 0 ? Math.max(stops.length - SHOWN, 0) : kept;
  const firstShown = stops[split]?.events[0].id;
  if (firstShown !== shownFrom) setShownFrom(firstShown);
  const next = step ? [step] : (story?.next ?? []);
  const more = story?.eventsTruncated ? "+" : "";
  const row = (stop: Stop, index: number) => (
    <StopRow
      key={stop.events[0].id}
      stop={stop}
      first={index === 0}
      // Older events than the first ones can exist.
      count={`${stop.events.length}${index === 0 ? more : ""}`}
    />
  );
  return (
    <ol aria-label="Timeline" className="flex flex-col">
      {split > 0 ? (
        <>
          <li ref={top} aria-hidden={!all}>
            <AnimatedReveal open={all}>
              <ol className="flex flex-col">{stops.slice(0, split).map(row)}</ol>
            </AnimatedReveal>
          </li>
          <Row
            first={!all}
            className={FADE_IN}
            mark={
              <span className="flex size-6 items-center justify-center rounded-full border bg-background [&>svg]:size-3.5">
                {all ? <ChevronsDownUp aria-hidden /> : <ChevronsUpDown aria-hidden />}
              </span>
            }
          >
            <button
              type="button"
              aria-expanded={all}
              onClick={() => {
                setAll(!all);
                focus(all ? null : top.current);
              }}
              className={cn(
                "text-muted-foreground hover:text-foreground md:pt-0.5",
                BUTTON,
                TAP_BOX,
              )}
            >
              {all ? `Hide ${split} earlier` : `${split}${more} earlier`}
            </button>
          </Row>
        </>
      ) : null}
      {stops.slice(split).map((stop, index) => row(stop, split + index))}
      <Row
        key="now"
        aria-current="step"
        mark={nowNode(!step)}
        drop={20}
        wide
        first={stops.length === 0}
        last={next.length === 0}
        out="next"
        className={next.length > 0 ? "pb-6" : undefined}
      >
        {children}
      </Row>
      {next.map((step, index) => (
        <Row
          key={step}
          mark={NEXT_NODE}
          into="next"
          out="next"
          last={index === next.length - 1}
          className={FADE_IN}
        >
          <p className="pt-0.5 text-sm">{step}</p>
        </Row>
      ))}
    </ol>
  );
}
