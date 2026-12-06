import { motion, useReducedMotion } from "motion/react";
import type { PersonaId } from "../types";
import { fitMascot, MascotImage, PERSONA_MASCOTS, ShadowBlob, shadowBox } from "./mascots";

export const PERSONA_IDS = Object.keys(PERSONA_MASCOTS) as PersonaId[];

/** The dark stage disc: the amber mascot needs it to stand out on the amber slide. */
const DISC = 262;
/** The mascot may rise past the top of the disc and spill past its sides. */
const MASCOT_H = 256;
const MASCOT_W = 310;
/** The feet stand this far above the bottom of the disc. */
const FLOOR = 30;
/** Half the card width less a margin: a render shifted to center its body stays inside the card. */
const HALF_CARD = 194;

/** The idle loop starts once the spring has settled. */
const IDLE = {
  duration: 1.1,
  delay: 1.6,
  repeat: Number.POSITIVE_INFINITY,
  repeatType: "mirror",
  ease: "easeInOut",
} as const;

/**
 * The persona's mascot on a dark disc with a contact shadow. It springs up
 * after the reason line, then bobs. Reduced motion: it simply stands there.
 */
export function PersonaMascot({ id }: { id: PersonaId }) {
  const reduced = useReducedMotion() ?? false;
  const art = PERSONA_MASCOTS[id];
  const { width, height } = fitMascot(art, MASCOT_H, MASCOT_W);
  // The body, not the props, stands on the middle of the disc.
  const left = Math.min(
    HALF_CARD - width,
    Math.max(-HALF_CARD, -Math.round(width * (art.body ?? 0.5))),
  );
  return (
    <div className="relative shrink-0" style={{ width: DISC, height: DISC }}>
      <motion.div
        className="absolute inset-0 overflow-hidden rounded-full bg-card"
        initial={reduced ? false : { scale: 0.4, opacity: 0 }}
        animate={{ scale: 1, opacity: 1 }}
        transition={{ type: "spring", stiffness: 240, damping: 20, delay: 0.5 }}
      >
        {/* A faint pool of light on the stage floor: the contact shadow needs it to show. */}
        <div
          className="absolute inset-x-6 h-14 rounded-full bg-foreground/10 blur-md"
          style={{ bottom: FLOOR - 28 }}
        />
      </motion.div>
      <div className="absolute left-1/2" style={{ width, height, bottom: FLOOR, marginLeft: left }}>
        <div className="absolute" style={shadowBox(art, width)}>
          <motion.div
            className="size-full"
            initial={reduced ? false : { scale: 0.3, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            transition={{ type: "spring", stiffness: 300, damping: 15, delay: 0.7 }}
          >
            <motion.div
              className="size-full"
              animate={reduced ? undefined : { scale: [1, 0.85], opacity: [1, 0.65] }}
              transition={IDLE}
            >
              <ShadowBlob />
            </motion.div>
          </motion.div>
        </div>
        <motion.div
          className="size-full origin-bottom"
          initial={reduced ? false : { y: 70, scale: 0.5, opacity: 0 }}
          animate={{ y: 0, scale: 1, opacity: 1 }}
          transition={{
            type: "spring",
            stiffness: 300,
            damping: 15,
            delay: 0.7,
            opacity: { duration: 0.2, delay: 0.7 },
          }}
        >
          <motion.div
            className="size-full"
            animate={reduced ? undefined : { y: [0, -9] }}
            transition={IDLE}
          >
            <MascotImage art={art} width={width} height={height} />
          </motion.div>
        </motion.div>
      </div>
    </div>
  );
}
