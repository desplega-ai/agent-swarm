import { AnimatePresence, motion } from "motion/react";
import type { CSSProperties } from "react";
import { cn } from "@/lib/utils";
import coderMov from "./dancers/coder.mov";
import coderWebm from "./dancers/coder.webm";
import coderStill from "./dancers/coder.webp";
import hexyMov from "./dancers/hexy.mov";
import hexyWebm from "./dancers/hexy.webm";
import hexyStill from "./dancers/hexy.webp";
import leadMov from "./dancers/lead.mov";
import leadWebm from "./dancers/lead.webm";
import leadStill from "./dancers/lead.webp";
import testerMov from "./dancers/tester.mov";
import testerWebm from "./dancers/tester.webm";
import testerStill from "./dancers/tester.webp";

/**
 * A mascot dance loop with a transparent background, 60 frames per second.
 * `webm` is VP9 with alpha. WebKit cannot show that alpha, so it gets `mov`
 * (HEVC with alpha). `still` is the first frame, for reduced motion.
 */
interface Dancer {
  webm: string;
  mov: string;
  still: string;
}

const DANCERS: Dancer[] = [
  { webm: hexyWebm, mov: hexyMov, still: hexyStill },
  { webm: leadWebm, mov: leadMov, still: leadStill },
  { webm: coderWebm, mov: coderMov, still: coderStill },
  { webm: testerWebm, mov: testerMov, still: testerStill },
];

/** The box one dancer is drawn in. The loops are 420 px tall, so this is half size. */
const DANCER_BOX = 210;
/** Space between the card and a dancer. */
const GAP = 48;

/** Chrome on iOS is WebKit too: every browser there needs the HEVC file. */
const WEBKIT =
  typeof navigator !== "undefined" &&
  /AppleWebKit/.test(navigator.userAgent) &&
  !/Chrome|Chromium|Edg|Android/.test(navigator.userAgent);

/**
 * Two mascots that dance beside the story card. They are decoration: they sit
 * outside the stage, take no pointer events, and show only when the window
 * has room for them on both sides. The pair changes with the slide, so the
 * whole crew gets a turn. Reduced motion gets still frames.
 */
export function SideDancers({
  stageWidth,
  step,
  reduced,
}: {
  stageWidth: number;
  /** The slide index: it picks the pair. */
  step: number;
  reduced: boolean;
}) {
  const offset = `calc(50% + ${stageWidth / 2 + GAP}px)`;
  const left = step % DANCERS.length;
  const right = (step + 2) % DANCERS.length;
  return (
    <div aria-hidden="true" className="pointer-events-none absolute inset-0 hidden lg:block">
      <Slot dancer={left} reduced={reduced} style={{ right: offset }} />
      <Slot dancer={right} reduced={reduced} style={{ left: offset }} mirrored />
    </div>
  );
}

function Slot({
  dancer,
  reduced,
  style,
  mirrored = false,
}: {
  dancer: number;
  reduced: boolean;
  style: CSSProperties;
  mirrored?: boolean;
}) {
  const { webm, mov, still } = DANCERS[dancer];
  const media = "absolute inset-0 size-full select-none object-contain";
  return (
    <div
      className={cn("absolute top-1/2", mirrored && "-scale-x-100")}
      style={{ ...style, width: DANCER_BOX, height: DANCER_BOX, marginTop: -DANCER_BOX / 2 }}
    >
      <AnimatePresence initial={false}>
        {reduced ? (
          <motion.img
            key={dancer}
            src={still}
            alt=""
            draggable={false}
            className={media}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.25 }}
          />
        ) : (
          <motion.video
            key={dancer}
            src={WEBKIT ? mov : webm}
            poster={still}
            autoPlay
            loop
            muted
            playsInline
            disablePictureInPicture
            className={media}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.25 }}
          />
        )}
      </AnimatePresence>
    </div>
  );
}
