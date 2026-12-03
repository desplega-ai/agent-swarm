import { type ReactNode, type Ref, useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { RECEIPT_H, RECEIPT_W } from "./export";
import { fmtCompact, fmtHour, fmtInt, fmtMultiple, fmtUsd } from "./format";
import type { PersonWrapped, SwarmWrapped, WrappedWindow } from "./types";

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
/** The paper may use this much of the card height; a long receipt scales down to fit. */
const PAPER_MAX_H = 1190;
/** A quoted failure reason longer than this is cut, so the line fits the paper. */
const OOPS_MAX_CHARS = 32;

/** `01 JAN - 03 DEC`. */
function period(span: WrappedWindow): string {
  const day = (d: Date) => `${String(d.getDate()).padStart(2, "0")} ${MONTHS[d.getMonth()]}`;
  return `${day(new Date(span.from))} - ${day(new Date(new Date(span.to).getTime() - 1))}`;
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/** A barcode from a seed: the same receipt always prints the same bars. */
function Barcode({
  seed,
  width = 700,
  height = 84,
}: {
  seed: string;
  width?: number;
  height?: number;
}) {
  let s = 0;
  for (const ch of seed) s = (s * 31 + ch.charCodeAt(0)) >>> 0;
  const rnd = () => {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    return s / 4294967296;
  };
  const bars: Array<{ x: number; w: number }> = [];
  let x = 0;
  let bar = true;
  while (x < width - 8) {
    const w = (1 + Math.floor(rnd() * 3)) * 4;
    if (bar) bars.push({ x, w });
    x += w;
    bar = !bar;
  }
  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className="mx-auto mt-6 block"
      aria-hidden="true"
    >
      <g fill="currentColor">
        {bars.map((b) => (
          <rect key={b.x} x={b.x} y={0} width={b.w} height={height} />
        ))}
      </g>
    </svg>
  );
}

/** A receipt line: label, dotted leader, value. `tall` is ESC/POS double height. */
function Row({
  label,
  value,
  sub,
  bold,
  tall,
}: {
  label: string;
  value: ReactNode;
  sub?: boolean;
  bold?: boolean;
  tall?: boolean;
}) {
  const grow = tall ? "inline-block origin-bottom scale-y-200" : undefined;
  return (
    <div
      className={cn(
        "flex items-baseline whitespace-nowrap",
        sub && "pl-[2ch] text-(--wrapped-ink-dim)",
        bold && "font-bold",
        tall && "pt-8 font-bold",
      )}
    >
      <span className={cn("min-w-0", grow ?? "truncate")}>{label}</span>
      <span className="wrapped-leader mx-[0.6ch] min-w-[2ch] flex-1 -translate-y-[7px]" />
      <span className={cn("shrink-0", grow)}>{value}</span>
    </div>
  );
}

function Dash() {
  return <div className="wrapped-dash my-4 h-[3px]" />;
}

function DoubleRule() {
  return <div className="my-4 h-[9px] border-y-[3px] border-(--wrapped-ink)" />;
}

/**
 * The share card: a thermal receipt of the year at a fixed 1080 x 1350, for
 * the PNG export. The share screen shows it scaled. "Hide cost" drops every
 * dollar figure; "hide names" turns people and agents into roles.
 */
export function Receipt({
  ref,
  swarm,
  person,
  hideCost,
  hideNames,
}: {
  ref?: Ref<HTMLDivElement>;
  swarm: SwarmWrapped;
  person: PersonWrapped | null;
  hideCost: boolean;
  hideNames: boolean;
}) {
  const { climb, savings, cast, shipLog, rhythm } = swarm;
  const year = swarm.window.year;
  const subs = savings?.subscriptions ?? null;
  const auto = savings?.automation ?? null;
  const tokens = savings?.tokens ?? null;
  const top = cast?.members[0] ?? null;
  const agents = climb?.agents ?? cast?.totalAgents ?? null;
  const oops = rhythm?.oops[0] ?? null;
  const who = person ? (hideNames ? "A TEAMMATE" : person.name.toUpperCase()) : null;
  const showMoney = !hideCost && (subs != null || auto != null);
  const total = person?.totalTasks ?? climb?.totalTasks ?? null;
  // "A TEAMMATE" is not a name: a hidden name prints the swarm code.
  const serial =
    (person && !hideNames ? person.name.toUpperCase() : "SWARM")
      .replace(/[^A-Z]/g, "")
      .slice(0, 3) || "SWM";

  // A long receipt (every chapter plus a person) scales down to fit the card.
  const paperRef = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState(1);
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure when the printed lines change
  useLayoutEffect(() => {
    const measure = () => {
      const h = paperRef.current?.offsetHeight ?? 0;
      setFit(h > PAPER_MAX_H ? PAPER_MAX_H / h : 1);
    };
    measure();
    void document.fonts.ready.then(measure);
  }, [person, hideCost, hideNames, swarm]);

  return (
    <div
      ref={ref}
      className="dark wrapped-receipt relative overflow-hidden bg-background"
      style={{ width: RECEIPT_W, height: RECEIPT_H }}
    >
      <div className="absolute inset-x-0 top-0 bottom-[100px] flex items-center justify-center">
        <div
          ref={paperRef}
          className="relative w-[900px] bg-(--wrapped-paper) px-11 pt-10 pb-9 font-mono text-[24px] leading-[32px] tabular-nums text-(--wrapped-ink)"
          style={{ transform: `rotate(-1deg) scale(${fit})` }}
        >
          <div className="text-center font-bold tracking-[0.2em]">AGENT SWARM</div>
          <div className="mt-1 text-center text-[44px] font-bold leading-[52px] tracking-[0.02em]">
            WRAPPED {year}
          </div>
          <div className="text-center text-(--wrapped-ink-dim)">
            ORDER #{year} / {period(swarm.window)}
          </div>
          <Dash />

          {climb ? <Row label="TASKS" value={fmtInt(climb.totalTasks)} /> : null}
          {climb?.completedPct != null ? (
            <Row label="COMPLETED" value={`${climb.completedPct.toFixed(1)}%`} />
          ) : null}
          {climb?.streakDays != null ? (
            <Row label="STREAK" value={`${fmtInt(climb.streakDays)} DAYS`} />
          ) : null}
          {agents != null ? <Row label="SERVED BY" value={`${fmtInt(agents)} AGENTS`} /> : null}
          {top ? (
            <Row
              label={hideNames ? "TOP AGENT" : `TOP AGENT, ${top.name.toUpperCase()}`}
              value={fmtInt(top.tasks)}
            />
          ) : null}
          {tokens ? <Row label="TOKENS" value={fmtCompact(tokens.total)} /> : null}
          {tokens?.cachePct != null ? (
            <Row label="FROM CACHE" value={`${Math.round(tokens.cachePct)}%`} sub />
          ) : null}
          {shipLog?.prLinks != null ? (
            <Row label="PR LINKS" value={fmtInt(shipLog.prLinks)} />
          ) : null}
          {rhythm ? <Row label="RUSH HOUR" value={fmtHour(rhythm.peakHour)} /> : null}
          {oops && !hideNames ? (
            <Row
              label={`"${clip(oops.label.toUpperCase(), OOPS_MAX_CHARS)}"`}
              value={`x${fmtInt(oops.count)}`}
            />
          ) : null}

          {showMoney || subs?.multiple != null ? <Dash /> : null}
          {subs && !hideCost ? (
            <Row label="SAVED BY SUBSCRIPTIONS" value={fmtUsd(subs.savedUsd)} bold />
          ) : null}
          {subs?.multiple != null ? (
            <Row
              label="PLANS PAID BACK"
              value={fmtMultiple(subs.multiple).toUpperCase()}
              sub={!hideCost}
            />
          ) : null}
          {auto && !hideCost ? (
            <Row
              label={`SAVED BY AUTOMATION, ${auto.windowDays} DAYS`}
              value={fmtUsd(auto.savedUsd)}
              bold
            />
          ) : null}
          {showMoney ? (
            <div className="mt-2 text-[19px] leading-[26px] text-(--wrapped-ink-dim)">
              *AT LIST PRICES. A RECEIPT, NOT AN INVOICE.
            </div>
          ) : null}

          {person && who ? (
            <>
              <Dash />
              <div className="-mx-2 my-2 bg-(--wrapped-ink) px-2 py-1 text-center font-bold text-(--wrapped-paper)">
                CUSTOMER COPY: {who}
              </div>
              <Row label="DIRECT ASKS" value={fmtInt(person.directAsks)} />
              {person.totalTasks > person.directAsks ? (
                <Row label="TASKS FANNED OUT" value={fmtInt(person.totalTasks)} />
              ) : null}
              <Row label="ACTIVE DAYS" value={fmtInt(person.activeDays)} />
              {person.peakHour != null ? (
                <Row label="PEAK HOUR" value={fmtHour(person.peakHour)} />
              ) : null}
              {person.persona ? (
                <div className="grid place-items-center pt-9 pb-6">
                  <div className="-rotate-[7deg] rounded-[14px] border-[6px] border-current px-7 pt-3 pb-2.5 text-center text-primary outline-solid outline-[3px] outline-offset-[6px] outline-current mix-blend-multiply">
                    <span className="block text-[18px] font-bold leading-[24px] tracking-[0.24em]">
                      CERTIFIED {year}
                    </span>
                    <span className="block text-[50px] font-bold leading-[62px] tracking-[0.04em]">
                      {person.persona.title.toUpperCase()}
                    </span>
                    <span className="block text-[18px] font-bold leading-[24px] tracking-[0.24em]">
                      {who}
                    </span>
                  </div>
                </div>
              ) : null}
            </>
          ) : null}

          <DoubleRule />
          {total != null ? <Row label="TOTAL TASKS" value={fmtInt(total)} tall /> : null}
          <Barcode seed={`SWARM-${year}-${who ?? "SWARM"}`} />
          <div className="mt-1 text-center text-[19px] tracking-[0.3em]">
            SW {year} {serial} 0001
          </div>
          <div className="mt-5 text-center font-bold tracking-[0.06em]">THANK YOU FOR SWARMING</div>
          <div className="text-center text-[19px] text-(--wrapped-ink-dim)">
            PLEASE COME AGAIN IN {year + 1}
          </div>
          <div className="wrapped-tear absolute inset-x-0 -bottom-[14px] h-[14px]" />
        </div>
      </div>
      <div className="absolute inset-x-0 bottom-12 text-center font-mono text-[20px] tracking-[0.14em] text-muted-foreground">
        AGENT-SWARM.DEV / WRAPPED
      </div>
    </div>
  );
}
