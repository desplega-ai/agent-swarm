import { animate, motion, useMotionValue, useReducedMotion, useTransform } from "motion/react";
import {
  type CSSProperties,
  type ReactNode,
  type Ref,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { cn } from "@/lib/utils";
import { BrandLogo } from "./brand";
import { RECEIPT_H, RECEIPT_W } from "./export";
import { fmtCompact, fmtHour, fmtInt, fmtMultiple, fmtUsd } from "./format";
import { SHIP_LABELS } from "./ship-labels";
import { fiberTexture, grainTexture, inkMaskTexture, paperLightTexture } from "./texture";
import type { PersonWrapped, SwarmWrapped, WrappedWindow } from "./types";

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

/** The printer slot, in card px: the paper comes out here. */
const SLOT_Y = 168;
/** The paper (with its torn edge) may use this much height below the slot. */
const PAPER_MAX_H = RECEIPT_H - SLOT_Y - 30;
const PAPER_W = 860;
/** The sheet hangs a little crooked from the slot. */
const REST_TILT = -0.7;
/** The paper moves this far out of the slot while it prints. */
const FEED = 80;
/**
 * The print runs in the steps of the `print` sound: 6 motor pulses of
 * 0.12 s every 0.16 s, then the tear at about 0.97 s.
 */
const PRINT_STEPS = 6;
const PRINT_S = 0.96;
const TEAR_MS = 990;
/** Wait for the slide to settle before the printer starts. */
const PRINT_DELAY_MS = 520;

/** A stepper motor: each step moves in its first 75%, then holds. */
function stepped(t: number): number {
  const x = t * PRINT_STEPS;
  const k = Math.min(PRINT_STEPS - 1, Math.floor(x));
  const m = Math.min(1, (x - k) / 0.75);
  return (k + m * m * (3 - 2 * m)) / PRINT_STEPS;
}

/** `01 JAN - 03 DEC`. */
function period(span: WrappedWindow): string {
  const day = (d: Date) => `${String(d.getDate()).padStart(2, "0")} ${MONTHS[d.getMonth()]}`;
  return `${day(new Date(span.from))} - ${day(new Date(new Date(span.to).getTime() - 1))}`;
}

/** A barcode from a seed: the same receipt always prints the same bars. */
function Barcode({
  seed,
  width = 680,
  height = 64,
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
      className="mx-auto mt-5 block"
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
/** A value struck out with a marker: the row stays, the number does not show. */
function Redacted({ ch }: { ch: number }) {
  return (
    <span
      role="img"
      aria-label="hidden"
      className="inline-block h-[0.72em] rounded-[2px] bg-(--wrapped-ink) align-baseline"
      style={{ width: `${Math.max(4, Math.min(ch, 16))}ch` }}
    />
  );
}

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
        tall && "pt-6 font-bold",
      )}
    >
      <span className={cn("min-w-0", grow ?? "truncate")}>{label}</span>
      <span className="wrapped-leader mx-[0.6ch] min-w-[2ch] flex-1 -translate-y-[7px]" />
      <span className={cn("shrink-0", grow)}>{value}</span>
    </div>
  );
}

function Dash() {
  return <div className="wrapped-dash my-3 h-[3px]" />;
}

function DoubleRule() {
  return <div className="my-3 h-[9px] border-y-[3px] border-(--wrapped-ink)" />;
}

/** The receipt printer at the top of the card: the brand, and the slot the paper comes out of. */
function Printer({ slotW }: { slotW: number }) {
  return (
    <div
      className="absolute inset-x-[64px] top-[40px] z-10 h-[140px] rounded-[34px] border border-border bg-card"
      style={{ boxShadow: "0 30px 60px -30px var(--wrapped-shadow)" }}
    >
      <div className="flex h-[100px] items-center justify-between px-10">
        <div className="flex items-center gap-5">
          <BrandLogo size={64} className="rounded-[16px] bg-background" />
          <span className="text-[42px] font-bold tracking-[-0.035em] text-foreground">
            Agent Swarm
          </span>
        </div>
        <span className="flex shrink-0 items-center gap-4 whitespace-nowrap font-mono text-[26px] tracking-[0.02em] text-muted-foreground">
          agent-swarm.dev
          {/* The power light. */}
          <span
            className="size-[14px] rounded-full bg-primary"
            style={{
              boxShadow: "0 0 18px 2px color-mix(in oklch, var(--color-primary) 70%, transparent)",
            }}
          />
        </span>
      </div>
      {/* A lit top edge. */}
      <div className="absolute inset-x-8 top-0 h-px bg-foreground/15" />
      {/* The slot: a dark slit with a lit lower lip. */}
      <div
        className="absolute left-1/2 h-[14px] -translate-x-1/2 rounded-full bg-background"
        style={{ top: SLOT_Y - 40 - 7, width: slotW }}
      />
      <div
        className="absolute left-1/2 h-px -translate-x-1/2 bg-foreground/15"
        style={{ top: SLOT_Y - 40 + 8, width: slotW - 24 }}
      />
    </div>
  );
}

/**
 * The share card: a branded receipt printer with the year's receipt hanging
 * from it, at a fixed 1080 x 1350 for the PNG export. The paper has grain,
 * fold creases, uneven light and patchy thermal ink, all from generated
 * textures that survive the export. "Hide cost" drops every dollar figure;
 * "Hide names" keeps every person and agent name off the card.
 *
 * With `print`, the receipt prints once: the paper feeds out of the slot in
 * the steps of the print sound, then it tears and sways to rest. Without it
 * (or under reduced motion) the receipt shows at rest, as in the export.
 */
export function Receipt({
  ref,
  swarm,
  person,
  swarmName = null,
  hideCost,
  hideNames,
  print = false,
  onPrintStart,
  onPrinted,
}: {
  ref?: Ref<HTMLDivElement>;
  swarm: SwarmWrapped;
  person: PersonWrapped | null;
  /** The organization name. Hidden with the other names. */
  swarmName?: string | null;
  hideCost: boolean;
  hideNames: boolean;
  /** Animate the print once, on mount. */
  print?: boolean;
  /** The motor starts: play the print sound. */
  onPrintStart?: () => void;
  /** The paper tore off and sways. */
  onPrinted?: () => void;
}) {
  const { climb, savings, cast, shipLog, rhythm } = swarm;
  const year = swarm.window.year;
  const subs = savings?.subscriptions ?? null;
  const auto = savings?.automation ?? null;
  const tokens = savings?.tokens ?? null;
  const top = cast?.members[0] ?? null;
  const agents = climb?.agents ?? cast?.totalAgents ?? null;
  // The data can lag the contract for a while: read the new fields defensively.
  const shipItems = (shipLog?.items ?? []).slice(0, 3);
  const delivered = shipLog?.delivered ?? null;
  const longest = rhythm?.longestSessions?.[0] ?? null;
  const who = person ? (hideNames ? "A TEAMMATE" : person.name.toUpperCase()) : null;
  // Hidden values stay as marker bars, so the paper keeps one size in every state.
  const hasMoney = subs != null || auto != null;
  const total = person?.totalTasks ?? climb?.totalTasks ?? null;
  // "A TEAMMATE" is not a name: a hidden name prints the swarm code.
  const serial =
    (person && !hideNames ? person.name.toUpperCase() : "SWARM")
      .replace(/[^A-Z]/g, "")
      .slice(0, 3) || "SWM";

  const textures = useMemo(
    () => ({
      grain: grainTexture(),
      fiber: fiberTexture(),
      light: paperLightTexture(),
      ink: inkMaskTexture(),
    }),
    [],
  );

  // A long receipt (every chapter plus a person) scales down to fit the card.
  const paperRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ h: 0, fit: 1 });
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure when the printed lines change
  useLayoutEffect(() => {
    const measure = () => {
      const h = paperRef.current?.offsetHeight ?? 0;
      setSize({ h, fit: h > PAPER_MAX_H ? PAPER_MAX_H / h : 1 });
    };
    measure();
    void document.fonts.ready.then(measure);
  }, [person, hideCost, hideNames, swarm, swarmName]);
  const { fit } = size;
  // How far the reveal must run: the sheet, its torn edge, and its shadow.
  const reach = Math.ceil(size.h * fit + 40);

  // Print: 0 = all paper inside the printer, 1 = all out.
  const reduced = useReducedMotion() ?? false;
  const animated = print && !reduced;
  const progress = useMotionValue(animated ? 0 : 1);
  const tilt = useMotionValue(animated ? 0 : REST_TILT);
  const drop = useMotionValue(0);
  const [printing, setPrinting] = useState(animated);
  const reachRef = useRef(reach);
  reachRef.current = reach;
  // The clip box rises from above the slot as the paper comes out: its lower
  // edge is the print line. The sheet inside moves the other way, minus the feed.
  const clipY = useTransform(progress, (p) => -(1 - p) * reachRef.current);
  const sheetY = useTransform(progress, (p) => (1 - p) * (reachRef.current - FEED));

  const callbacks = useRef({ onPrintStart, onPrinted });
  callbacks.current = { onPrintStart, onPrinted };
  // biome-ignore lint/correctness/useExhaustiveDependencies: prints once, on mount
  useEffect(() => {
    if (!print) return;
    if (!animated) {
      // No motion: the sounds still play, the paper is already out.
      callbacks.current.onPrintStart?.();
      const done = window.setTimeout(() => callbacks.current.onPrinted?.(), 900);
      return () => window.clearTimeout(done);
    }
    // Start from paper-in on every run (StrictMode runs effects twice).
    progress.set(0);
    tilt.set(0);
    setPrinting(true);
    const stops: Array<() => void> = [];
    const start = window.setTimeout(() => {
      callbacks.current.onPrintStart?.();
      const feed = animate(progress, 1, { duration: PRINT_S, ease: stepped });
      stops.push(() => feed.stop());
    }, PRINT_DELAY_MS);
    const tear = window.setTimeout(() => {
      setPrinting(false);
      const sway = animate(tilt, REST_TILT, {
        type: "spring",
        stiffness: 120,
        damping: 5,
        velocity: 26,
      });
      const settle = animate(drop, 0, {
        type: "spring",
        stiffness: 260,
        damping: 12,
        velocity: 70,
      });
      stops.push(
        () => sway.stop(),
        () => settle.stop(),
      );
      callbacks.current.onPrinted?.();
    }, PRINT_DELAY_MS + TEAR_MS);
    return () => {
      window.clearTimeout(start);
      window.clearTimeout(tear);
      for (const stop of stops) stop();
      progress.set(1);
      tilt.set(REST_TILT);
      drop.set(0);
    };
  }, []);

  const paperW = PAPER_W * fit;

  return (
    <div
      ref={ref}
      className="dark wrapped-receipt relative overflow-hidden bg-background"
      style={{ width: RECEIPT_W, height: RECEIPT_H }}
    >
      {/* The card: two soft lights and a fine grain. */}
      <div
        aria-hidden="true"
        className="absolute inset-0"
        style={{
          background: [
            "radial-gradient(60% 45% at 18% 92%, color-mix(in oklch, var(--color-primary) 30%, transparent), transparent)",
            "radial-gradient(55% 40% at 92% 30%, color-mix(in oklch, var(--color-status-paused) 22%, transparent), transparent)",
            "radial-gradient(50% 35% at 70% 105%, color-mix(in oklch, var(--color-status-error) 18%, transparent), transparent)",
          ].join(", "),
        }}
      />
      {textures.grain ? (
        <div
          aria-hidden="true"
          className="absolute inset-0 opacity-50"
          style={{ backgroundImage: `url(${textures.grain})`, backgroundSize: "160px 160px" }}
        />
      ) : null}

      <Printer slotW={paperW + 44} />

      {/* Everything above the slot is inside the printer. */}
      <div className="absolute inset-x-0 bottom-0 z-20 overflow-hidden" style={{ top: SLOT_Y }}>
        <motion.div
          className="absolute inset-0"
          style={{ rotate: tilt, y: drop, transformOrigin: "50% 0" }}
        >
          <motion.div
            className={cn("absolute inset-x-0 top-0", printing && "overflow-hidden")}
            style={{ height: reach, y: printing ? clipY : 0 }}
          >
            <motion.div
              className="absolute inset-x-0 top-0"
              style={{ height: reach, y: printing ? sheetY : 0 }}
            >
              <div
                ref={paperRef}
                className="wrapped-paper absolute top-0 left-1/2 font-mono text-[24px] leading-[30px] tabular-nums text-(--wrapped-ink)"
                style={{
                  width: PAPER_W,
                  transform: `translateX(-50%) scale(${fit})`,
                  transformOrigin: "50% 0",
                }}
              >
                <div
                  className="relative px-11 pt-9 pb-8"
                  style={
                    textures.ink
                      ? ({
                          maskImage: `url(${textures.ink})`,
                          maskSize: "192px 192px",
                          WebkitMaskImage: `url(${textures.ink})`,
                          WebkitMaskSize: "192px 192px",
                        } as CSSProperties)
                      : undefined
                  }
                >
                  <div className="text-center font-bold tracking-[0.2em]">AGENT SWARM</div>
                  <div className="mt-1 text-center text-[46px] font-bold leading-[54px] tracking-[0.02em]">
                    WRAPPED {year}
                  </div>
                  {swarmName ? (
                    <div className="truncate text-center font-bold tracking-[0.08em]">
                      {hideNames ? <Redacted ch={swarmName.length} /> : swarmName.toUpperCase()}
                    </div>
                  ) : null}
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
                  {agents != null ? (
                    <Row label="SERVED BY" value={`${fmtInt(agents)} AGENTS`} />
                  ) : null}
                  {top ? (
                    <Row
                      label={hideNames ? "TOP AGENT" : `TOP AGENT, ${top.name.toUpperCase()}`}
                      value={fmtInt(top.tasks)}
                    />
                  ) : null}
                  {tokens ? <Row label="TOKENS" value={fmtCompact(tokens.total)} /> : null}

                  {shipItems.length > 0 || delivered != null ? <Dash /> : null}
                  {shipItems.map((item) => (
                    <Row
                      key={item.id}
                      label={SHIP_LABELS[item.id]?.receipt ?? item.id.toUpperCase()}
                      value={fmtInt(item.count)}
                    />
                  ))}
                  {delivered != null ? (
                    <Row label="DELIVERED" value={fmtInt(delivered)} bold />
                  ) : null}
                  {rhythm || longest ? <Dash /> : null}
                  {rhythm ? <Row label="RUSH HOUR" value={fmtHour(rhythm.peakHour)} /> : null}
                  {longest ? (
                    <Row label="LONGEST SESSION" value={`${fmtInt(longest.tasks)} TASKS`} />
                  ) : null}

                  {hasMoney ? <Dash /> : null}
                  {subs ? (
                    <Row
                      label="SAVED BY SUBSCRIPTIONS"
                      value={hideCost ? <Redacted ch={7} /> : fmtUsd(subs.savedUsd)}
                      bold
                    />
                  ) : null}
                  {subs?.multiple != null ? (
                    <Row
                      label="PLANS PAID BACK"
                      value={fmtMultiple(subs.multiple).toUpperCase()}
                      sub
                    />
                  ) : null}
                  {auto ? (
                    <Row
                      label={`SAVED BY AUTOMATION, ${auto.windowDays} DAYS`}
                      value={hideCost ? <Redacted ch={7} /> : fmtUsd(auto.savedUsd)}
                      bold
                    />
                  ) : null}
                  {hasMoney ? (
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
                      {person.delivered != null ? (
                        <Row label="DELIVERED" value={fmtInt(person.delivered)} />
                      ) : null}
                      {person.persona ? (
                        <div className="grid place-items-center pt-6 pb-3">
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
                  <div className="mt-5 text-center font-bold tracking-[0.06em]">
                    THANK YOU FOR SWARMING
                  </div>
                  <div className="text-center text-[19px] text-(--wrapped-ink-dim)">
                    AGENT-SWARM.DEV
                  </div>
                </div>

                {/* Paper: fibres, grain, then folds and light over the ink too. */}
                <div aria-hidden="true" className="pointer-events-none absolute inset-0">
                  {textures.fiber ? (
                    <div
                      className="absolute inset-0"
                      style={{
                        backgroundImage: `url(${textures.fiber})`,
                        backgroundSize: "256px 256px",
                      }}
                    />
                  ) : null}
                  {textures.grain ? (
                    <div
                      className="absolute inset-0 opacity-80"
                      style={{
                        backgroundImage: `url(${textures.grain})`,
                        backgroundSize: "160px 160px",
                      }}
                    />
                  ) : null}
                  {textures.light ? (
                    <div
                      className="absolute inset-0"
                      style={{
                        backgroundImage: `url(${textures.light})`,
                        backgroundSize: "100% 100%",
                      }}
                    />
                  ) : null}
                  {/* A tired dot on the print head leaves a pale line down the sheet. */}
                  <div className="absolute inset-y-0 left-[61.5%] w-[2px] bg-(--wrapped-paper) opacity-60" />
                </div>
                <div className="wrapped-tear absolute inset-x-0 -bottom-[11px] h-[11px]" />
              </div>
            </motion.div>
          </motion.div>
        </motion.div>
        {/* The printer lip shades the paper right under the slot. */}
        <div
          aria-hidden="true"
          className="wrapped-lip-shadow absolute top-0 left-1/2 h-[46px] -translate-x-1/2"
          style={{ width: paperW + 8 }}
        />
      </div>
    </div>
  );
}
