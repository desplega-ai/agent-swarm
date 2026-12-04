import { Copy, Download, Maximize2, Pause, Play, Volume2, VolumeX, X } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion, useSpring } from "motion/react";
import {
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Link, useLocation } from "react-router-dom";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { cn } from "@/lib/utils";
import type { WrappedAudio } from "./audio";
import { Backdrop, moodFor } from "./backdrop";
import { BrandLogo } from "./brand";
import { canCopyImage, copyPng, downloadBlob, slidePng } from "./export";
import { MusicBar } from "./music-bar";
import { PageFrame } from "./page-frame";
import { SNAPPY, SWIFT } from "./parts";
import { SideDancers } from "./side-dancers";
import { IntroBeat, RevealCurtain, SlideBody } from "./slides/intro";
import type { SlideIntro } from "./slides/intros";
import { fitSlideMs, INTRO_MS, SETTLE_MS } from "./timing";

/** The hover lean of the card, in degrees at the edge. */
const MAX_TILT_DEG = 2;
const TILT_SPRING = { stiffness: 70, damping: 20, mass: 0.8 } as const;

/**
 * The slide change: the new slide slides in from the side it comes from and
 * settles from a slight scale, the old one drifts the other way and fades.
 * Transform and opacity only. Reduced motion: a plain fade.
 */
const TURN = {
  enter: (dir: number) => ({ opacity: 0, x: dir * 64, scale: 0.96 }),
  center: {
    opacity: 1,
    x: 0,
    scale: 1,
    transition: {
      opacity: { duration: 0.4, ease: SNAPPY },
      x: { duration: 0.7, ease: SWIFT },
      scale: { duration: 0.8, ease: SWIFT },
    },
  },
  exit: (dir: number) => ({
    opacity: 0,
    x: dir * -40,
    scale: 1.03,
    transition: { duration: 0.24, ease: SNAPPY },
  }),
};

const FADE = {
  enter: { opacity: 0 },
  center: { opacity: 1, transition: { duration: 0.42, ease: SNAPPY } },
  exit: { opacity: 0, transition: { duration: 0.2, ease: SNAPPY } },
};

/** One story slide. */
export interface StorySlide {
  key: string;
  /** Names the slide for screen readers. */
  label: string;
  /** Waits for the viewer (Start, a pick, the share screen): no auto-advance. */
  wait?: boolean;
  /** The amber slide: the stage turns amber and the chrome turns dark. */
  amber?: boolean;
  /** The title page: no number in the counter, and the slides after it count from 01. */
  unnumbered?: boolean;
  /**
   * The setup beat: a joke and its mascot play before `content` mounts, each time
   * the slide shows. Ignored on a slide that waits and under reduced motion.
   */
  intro?: SlideIntro;
  content: ReactNode;
}

/** The current slide's two beats: does it open with a setup, and is the setup over. */
interface Beat {
  key: string;
  setup: boolean;
  revealed: boolean;
  /** The viewer skipped the setup: the timer jumps to the reveal. */
  skipped: boolean;
}

/** The stage is designed at this size and scaled to fit the window. */
const STAGE_W = 420;
const STAGE_H = 746;

/** Focus in one of these types text: arrow keys and Space belong to it. */
const TYPING_TARGET =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="combobox"], [role="listbox"], [role="menu"], [role="option"]';
/** An open popover, menu, or dialog owns the keyboard. */
const OPEN_OVERLAY =
  '[role="dialog"]:not([data-wrapped-overlay]), [role="alertdialog"], [role="menu"], [role="listbox"]';
/** Space already presses a focused control. */
const CONTROL_TARGET =
  'button, a[href], summary, [role="button"], [role="link"], [role="switch"], [role="checkbox"]';
/** A click on one of these is not a tap to move. */
const NO_TAP = "button, a, input, label, [role='switch'], [data-no-tap]";

/** Scale for the 420 x 746 stage: fit the window less `reserve` px of height, never above 1. */
function useStageScale(reserve: number): number {
  const [scale, setScale] = useState(1);
  useLayoutEffect(() => {
    const fit = () =>
      setScale(
        Math.max(
          0.4,
          Math.min(1, (window.innerWidth - 24) / STAGE_W, (window.innerHeight - reserve) / STAGE_H),
        ),
      );
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [reserve]);
  return scale;
}

/** The overlay's own params, carried to the full-screen route. */
function fullScreenSearch(search: string): string {
  const from = new URLSearchParams(search);
  const to = new URLSearchParams();
  for (const key of ["s", "user"]) {
    const value = from.get(key);
    if (value) to.set(key, value);
  }
  const text = to.toString();
  return text ? `?${text}` : "";
}

function useDocumentHidden(): boolean {
  const [hidden, setHidden] = useState(() => document.hidden);
  useEffect(() => {
    const update = () => setHidden(document.hidden);
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  return hidden;
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/**
 * The Stories frame: a 9:16 stage with story segments, tap zones, arrow keys,
 * a pause control (WCAG 2.2.2), a mute toggle and a slide counter. A slide
 * advances after about 7 seconds unless it waits for the viewer, the viewer
 * paused, the tab is hidden, or the viewer prefers reduced motion.
 */
export function Stories({
  year,
  slides,
  index,
  onIndexChange,
  audio,
  variant,
  swarmName,
  onClose,
}: {
  year: number;
  slides: StorySlide[];
  index: number;
  onIndexChange: (index: number) => void;
  audio: WrappedAudio;
  /** `page` is the full-screen route, `overlay` runs over the dashboard. */
  variant: "page" | "overlay";
  swarmName: string | null;
  /** Overlay only: gives the page back. */
  onClose?: () => void;
}) {
  const reduced = useReducedMotion() ?? false;
  // The full-screen page keeps room for its title bar above the card.
  const scale = useStageScale(variant === "page" ? 196 : 92);
  const location = useLocation();
  const hidden = useDocumentHidden();
  const [paused, setPaused] = useState(false);
  const stageRef = useRef<HTMLElement>(null);
  const slide = slides[index];
  const last = slides.length - 1;
  const autoAdvance = !reduced && !slide?.wait && index < last;
  // The pace fits the song: it ends, and starts again, on the last slide.
  const slideMs = fitSlideMs(
    slides.filter((s, i) => !s.wait && i < last).map((s) => ({ intro: Boolean(s.intro) })),
    slides.filter((s, i) => s.wait && i > 0 && i < last).length,
  );

  // The setup plays every time the viewer lands on a slide, also on back and
  // forward. The beat is set during render, so the data never mounts (and
  // counts up) before it.
  const [beat, setBeat] = useState<Beat | null>(null);
  let current = beat;
  if (slide && beat?.key !== slide.key) {
    current = {
      key: slide.key,
      setup: Boolean(slide.intro) && !slide.wait && !reduced,
      revealed: false,
      skipped: false,
    };
    setBeat(current);
  }
  const inSetup = Boolean(current?.setup && !current.revealed && slide?.intro && !reduced);
  const reveal = (skipped: boolean) => {
    if (!inSetup || !slide) return;
    setBeat({ key: slide.key, setup: true, revealed: true, skipped });
    audio.sfx("reveal");
  };
  // The amber slide turns amber on the reveal, not during its joke.
  const amber = Boolean(slide?.amber) && !inSetup;
  const offset = slides[0]?.unnumbered ? 1 : 0;
  // Forward moves enter from the right, back moves from the left.
  const prevIndex = useRef(index);
  const direction = index >= prevIndex.current ? 1 : -1;
  const [changes, setChanges] = useState(0);
  useEffect(() => {
    if (prevIndex.current === index) return;
    prevIndex.current = index;
    setChanges((n) => n + 1);
  }, [index]);

  const goTo = (next: number) => {
    const target = Math.max(0, Math.min(last, next));
    if (target === index) return;
    // The control that moved us leaves with its slide: keep focus on the stage.
    const stage = stageRef.current;
    const active = document.activeElement;
    if (stage && active && stage.contains(active) && !active.closest("[data-wrapped-chrome]")) {
      stage.focus({ preventScroll: true });
    }
    onIndexChange(target);
  };
  // During the setup, forward means "show me the data", not the next slide.
  const next = () => (inSetup ? reveal(true) : goTo(index + 1));
  const prev = () => goTo(index - 1);
  // Only a slide that moves by itself can pause: Space on a waiting slide does nothing.
  const togglePause = () => {
    if (autoAdvance) setPaused((p) => !p);
  };

  // When this slide's data came on: an image waits for the entrance to end.
  const shownAt = useRef(0);
  const shownKey = slide && !inSetup ? slide.key : null;
  useEffect(() => {
    if (shownKey !== null) shownAt.current = performance.now();
  }, [shownKey]);

  // The slide as an image. The timer stops first, so the slide in the image
  // is the slide on screen. A click during the entrance waits for the full slide.
  const [exporting, setExporting] = useState<"download" | "copy" | null>(null);
  const canCopy = canCopyImage();
  const exportSlide = async (how: "download" | "copy") => {
    const stage = stageRef.current;
    if (!stage || exporting || !slide || inSetup) return;
    if (autoAdvance) setPaused(true);
    setExporting(how);
    const wait = shownAt.current + SETTLE_MS - performance.now();
    const png =
      wait > 0
        ? new Promise<void>((done) => window.setTimeout(done, wait)).then(() =>
            slidePng(stage, STAGE_W, STAGE_H),
          )
        : slidePng(stage, STAGE_W, STAGE_H);
    try {
      if (how === "copy") {
        // The clipboard takes the promise: Safari allows the write only inside the click.
        await copyPng(png);
        toast.success("Slide copied");
      } else {
        const fileName = `swarm-wrapped-${year}-${slide.key}.png`;
        downloadBlob(await png, fileName);
        toast.success(`Saved ${fileName}`);
      }
    } catch {
      toast.error(
        how === "copy"
          ? "Could not copy the image. Download it instead."
          : "Could not make the image. Try again.",
      );
    } finally {
      setExporting(null);
    }
  };

  const latest = useRef({ next, prev, togglePause, toggleMuted: audio.toggleMuted });
  latest.current = { next, prev, togglePause, toggleMuted: audio.toggleMuted };
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.repeat) return;
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (document.querySelector(OPEN_OVERLAY)) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest(TYPING_TARGET)) return;
      const keys = latest.current;
      if (event.key === "ArrowRight") keys.next();
      else if (event.key === "ArrowLeft") keys.prev();
      else if (event.key === " " && !target?.closest(CONTROL_TARGET)) keys.togglePause();
      else if (event.key === "m" || event.key === "M") keys.toggleMuted();
      else return;
      event.preventDefault();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  function onStageClick(event: MouseEvent<HTMLElement>) {
    if ((event.target as Element).closest(NO_TAP)) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (event.clientX - rect.left < rect.width / 2) prev();
    else next();
  }

  // The card leans a little toward the mouse, like a card held in the hand.
  const tiltX = useSpring(0, TILT_SPRING);
  const tiltY = useSpring(0, TILT_SPRING);
  const onTilt = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (reduced || event.pointerType !== "mouse") return;
    const bounds = event.currentTarget.getBoundingClientRect();
    tiltY.set(((event.clientX - bounds.left) / bounds.width - 0.5) * 2 * MAX_TILT_DEG);
    tiltX.set(-((event.clientY - bounds.top) / bounds.height - 0.5) * 2 * MAX_TILT_DEG);
  };
  const endTilt = () => {
    tiltX.set(0);
    tiltY.set(0);
  };

  if (!slide) return null;

  return (
    <div
      className={cn(
        "relative flex h-dvh flex-col items-center justify-center gap-3 overflow-hidden px-3",
        variant === "page" && "bg-background",
      )}
    >
      {variant === "page" ? (
        <PageFrame year={year} swarmName={swarmName} />
      ) : (
        <>
          {/* A click on the blurred page behind the card does nothing: only
              Close and Escape give the page back, so a stray click keeps the story. */}
          <div className="absolute top-3 right-4 z-10 flex items-center gap-1">
            <Button asChild variant="ghost" size="sm" className="text-muted-foreground">
              <Link to={`/wrapped/${year}${fullScreenSearch(location.search)}`}>
                <Maximize2 />
                Full screen
              </Link>
            </Button>
            <Button variant="outline" size="sm" onClick={onClose}>
              <X />
              Close
              <Kbd aria-hidden="true">Esc</Kbd>
            </Button>
          </div>
        </>
      )}
      <SideDancers stageWidth={STAGE_W * scale} step={index} reduced={reduced} />
      <motion.div
        className="relative shrink-0"
        onPointerMove={onTilt}
        onPointerLeave={endTilt}
        style={{
          width: STAGE_W * scale,
          height: STAGE_H * scale,
          rotateX: tiltX,
          rotateY: tiltY,
          transformPerspective: 1100,
        }}
      >
        {/* Arrow keys and Space work from anywhere on the page; the tap
            zones are the pointer shortcut for the same moves. */}
        <section
          ref={stageRef}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: the stage is a keyboard stop (Space pauses from it), and focus lands here when the control that moved a slide leaves with it
          tabIndex={0}
          aria-roledescription="carousel"
          aria-label={`Swarm Wrapped ${year}`}
          onClick={onStageClick}
          className={cn(
            "relative origin-top-left select-none overflow-hidden rounded-3xl border outline-none",
            "focus-visible:ring-2 focus-visible:ring-ring/60",
            "bg-card",
            amber && "border-primary",
          )}
          style={{ width: STAGE_W, height: STAGE_H, transform: `scale(${scale})` }}
        >
          {/* The amber slide fades in over the card: opacity only. */}
          <div
            aria-hidden="true"
            className={cn(
              "pointer-events-none absolute inset-0 bg-primary transition-opacity duration-[420ms] ease-swift",
              amber ? "opacity-100" : "opacity-0",
            )}
          />
          <Backdrop mood={moodFor(slide.key, amber)} pulse={changes} reduced={reduced} />
          <div
            data-wrapped-chrome
            className={cn(
              "pointer-events-none absolute inset-x-0 top-0 z-30 px-4 pt-3.5",
              amber ? "text-primary-foreground" : "text-foreground",
            )}
          >
            <div className="flex gap-1" aria-hidden="true" data-export-hide>
              {slides.map((s, i) => (
                <span
                  key={s.key}
                  className={cn(
                    "h-[3px] flex-1 overflow-hidden rounded-full",
                    amber ? "bg-primary-foreground/20" : "bg-foreground/20",
                  )}
                >
                  {i === index && autoAdvance ? (
                    // The segment spans the setup and the data. A skip jumps
                    // it to the reveal, so the data keeps its full time.
                    <span
                      key={`${s.key}:${index}:${current?.skipped ? "skipped" : ""}`}
                      className={cn(
                        "wrapped-progress block h-full rounded-full",
                        amber ? "bg-primary-foreground" : "bg-foreground",
                      )}
                      style={
                        {
                          "--wrapped-slide-ms": `${slideMs + (current?.setup ? INTRO_MS : 0)}ms`,
                          animationDelay: current?.skipped ? `-${INTRO_MS}ms` : undefined,
                          animationPlayState: paused || hidden ? "paused" : "running",
                        } as CSSProperties
                      }
                      onAnimationEnd={(event) => {
                        if (event.target === event.currentTarget) next();
                      }}
                    />
                  ) : (
                    <span
                      className={cn(
                        "block h-full origin-left rounded-full",
                        amber ? "bg-primary-foreground" : "bg-foreground",
                      )}
                      // The current slide is full when it runs no timer: it waits for
                      // the viewer, or reduced motion stops the timer.
                      style={{ transform: `scaleX(${i <= index ? 1 : 0})` }}
                    />
                  )}
                </span>
              ))}
            </div>
            <div className="mt-3 flex items-center justify-between">
              <div className="flex items-center gap-2 text-xs font-semibold">
                <BrandLogo size={22} ink={amber} />
                Swarm Wrapped
                {/* Only the exported image shows the year here. */}
                <span
                  data-export-only
                  aria-hidden="true"
                  className={cn("font-mono opacity-0", !amber && "text-primary")}
                >
                  {year}
                </span>
              </div>
              <div className="pointer-events-auto flex items-center gap-1" data-export-hide>
                {paused && autoAdvance ? (
                  <span
                    className={cn(
                      "mr-1 font-mono text-[10px] uppercase tracking-[0.08em]",
                      amber ? "text-primary-foreground" : "text-muted-foreground",
                    )}
                  >
                    Paused
                  </span>
                ) : null}
                {/* The counter matches the slides' own numbers ("16 SWARM TYPE"
                    is 16 here too): the title page is not counted. */}
                <span
                  className={cn(
                    "mr-1.5 font-mono text-meta tabular-nums",
                    amber ? "text-primary-foreground" : "text-muted-foreground",
                    slide.unnumbered && "invisible",
                  )}
                >
                  {pad2(index + 1 - offset)} / {pad2(slides.length - offset)}
                </span>
                {/* Only a slide that moves by itself can pause. Elsewhere the
                    button is gone (not greyed out), and its slot stays so the
                    counter does not jump. Reduced motion never advances. */}
                {reduced ? null : autoAdvance ? (
                  <ChromeButton
                    label={paused ? "Play slides" : "Pause slides"}
                    shortcut="Space"
                    amber={amber}
                    onClick={togglePause}
                  >
                    {paused ? <Play /> : <Pause />}
                  </ChromeButton>
                ) : (
                  <span aria-hidden="true" className="size-8" />
                )}
                <ChromeButton
                  label={audio.muted ? "Turn sound on (M)" : "Turn sound off (M)"}
                  amber={amber}
                  onClick={audio.toggleMuted}
                >
                  {audio.muted ? <VolumeX /> : <Volume2 />}
                </ChromeButton>
                {onClose ? (
                  <ChromeButton label="Close Swarm Wrapped" amber={amber} onClick={onClose}>
                    <X />
                  </ChromeButton>
                ) : (
                  <ChromeButton label="Close Swarm Wrapped" amber={amber} to="/">
                    <X />
                  </ChromeButton>
                )}
              </div>
            </div>
          </div>

          {/* Only the slide name is announced, and only when nothing moves by
              itself (WAI carousel pattern). The slide body is not a live region. */}
          <p className="sr-only" aria-live={paused || !autoAdvance ? "polite" : "off"}>
            {`${index + 1} of ${slides.length}: ${slide.label}`}
          </p>
          <AnimatePresence initial={false} custom={direction}>
            <motion.article
              key={slide.key}
              custom={direction}
              variants={reduced ? FADE : TURN}
              initial="enter"
              animate="center"
              exit="exit"
              aria-roledescription="slide"
              aria-label={`${index + 1} of ${slides.length}: ${slide.label}`}
              className="absolute inset-0"
            >
              <AnimatePresence mode="wait" initial={false}>
                {inSetup && slide.intro ? (
                  <IntroBeat key="setup" intro={slide.intro} paused={paused || hidden} />
                ) : (
                  <SlideBody
                    key="data"
                    kind={current?.setup && current.revealed ? slide.intro?.reveal : undefined}
                  >
                    {slide.content}
                  </SlideBody>
                )}
              </AnimatePresence>
            </motion.article>
          </AnimatePresence>
          {current?.setup && current.revealed && slide.intro ? (
            <RevealCurtain key={`curtain:${slide.key}`} kind={slide.intro.reveal} />
          ) : null}
          {/* Times the setup. A CSS clock, so it pauses with the story. */}
          {inSetup ? (
            <span
              key={`clock:${slide.key}`}
              aria-hidden="true"
              data-export-hide
              className="wrapped-intro-clock pointer-events-none absolute size-px opacity-0"
              style={
                {
                  "--wrapped-intro-ms": `${INTRO_MS}ms`,
                  animationPlayState: paused || hidden ? "paused" : "running",
                } as CSSProperties
              }
              onAnimationEnd={(event) => {
                if (event.target === event.currentTarget) reveal(false);
              }}
            />
          ) : null}
          {/* Only the exported image shows where the slide comes from. */}
          <p
            data-export-only
            aria-hidden="true"
            className={cn(
              "pointer-events-none absolute inset-x-0 bottom-2.5 z-30 text-center font-mono text-[9px] tracking-[0.08em] opacity-0",
              amber ? "text-primary-foreground/70" : "text-muted-foreground",
            )}
          >
            agent-swarm.dev
          </p>
        </section>
      </motion.div>

      <div className="flex shrink-0 items-center gap-1.5 font-mono text-meta text-muted-foreground">
        <KeyButton label="Previous slide" disabled={index === 0} onClick={prev}>
          ←
        </KeyButton>
        <KeyButton label="Next slide" disabled={index === last} onClick={next}>
          →
        </KeyButton>
        <span>or tap a side</span>
        {!autoAdvance ? null : (
          <span className="hidden items-center gap-1.5 sm:inline-flex">
            <span aria-hidden="true">·</span>
            <Kbd aria-hidden="true">Space</Kbd>
            <span>to pause</span>
          </span>
        )}
        {/* A slide that waits for the viewer holds controls, not a picture. */}
        {slide.wait ? null : (
          <span className="ml-2 inline-flex items-center gap-1">
            <ExportButton
              label="Download this slide as a PNG"
              busy={exporting === "download"}
              disabled={exporting !== null || inSetup}
              onClick={() => void exportSlide("download")}
            >
              <Download />
              PNG
            </ExportButton>
            {canCopy ? (
              <ExportButton
                label="Copy this slide as an image"
                busy={exporting === "copy"}
                disabled={exporting !== null || inSetup}
                onClick={() => void exportSlide("copy")}
              >
                <Copy />
                Copy
              </ExportButton>
            ) : null}
          </span>
        )}
      </div>
      <MusicBar audio={audio} width={STAGE_W * scale} />
    </div>
  );
}

/** A chrome icon button. It takes the chrome's color, also on the amber slide. */
function ChromeButton({
  label,
  shortcut,
  amber,
  onClick,
  to,
  children,
}: {
  label: string;
  shortcut?: string;
  amber: boolean;
  onClick?: () => void;
  to?: string;
  children: ReactNode;
}) {
  const className = cn(
    "text-inherit hover:bg-current/10 hover:text-inherit dark:hover:bg-current/10 [&_svg]:size-4",
    amber && "focus-visible:ring-primary-foreground/60",
  );
  if (to) {
    return (
      <Button asChild variant="ghost" size="icon-sm" className={className}>
        <Link to={to} aria-label={label} title={label}>
          {children}
        </Link>
      </Button>
    );
  }
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label={label}
      title={label}
      aria-keyshortcuts={shortcut}
      onClick={onClick}
      className={className}
    >
      {children}
    </Button>
  );
}

/** A small text button under the stage: the slide as an image. */
function ExportButton({
  label,
  busy,
  disabled,
  onClick,
  children,
}: {
  label: string;
  busy: boolean;
  disabled: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-busy={busy}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "inline-flex h-5 items-center gap-1 rounded-sm border border-border bg-muted/60 px-1.5 font-mono text-[10px] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 disabled:opacity-50 [&_svg]:size-3",
        busy && "animate-pulse",
      )}
    >
      {children}
    </button>
  );
}

/** A keycap-shaped button under the stage: the arrow keys, for pointer and touch. */
function KeyButton({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="inline-flex h-5 min-w-5 items-center justify-center rounded-sm border border-border bg-muted/60 px-1 font-mono text-[10px] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 disabled:opacity-50"
    >
      {children}
    </button>
  );
}
