/** The setup beat (the joke) of a slide. */
export const INTRO_MS = 2600;
/** The longest a slide shows its data. A short story keeps this pace. */
export const SLIDE_MS_MAX = 7200;
/** The shortest: a long story speeds up to here and no further. */
export const SLIDE_MS_MIN = 5500;

/** The song is 3:26 (`audio/track.mp3`). */
export const SONG_MS = 206_000;
/** The song still has this much to play when the last slide (the receipt) arrives. */
const TAIL_MS = 10_000;
/** About how long a viewer takes to pick a person. */
const PICK_MS = 10_000;

/**
 * How long each slide shows its data, so that the story from Start to the
 * receipt takes one pass of the song less its last seconds: the song ends on
 * the receipt and starts again there. `slides` are the ones that advance on
 * their own, `intro` says if a joke plays first.
 */
export function fitSlideMs(slides: { intro: boolean }[], picks: number): number {
  if (slides.length === 0) return SLIDE_MS_MAX;
  const jokes = slides.filter((slide) => slide.intro).length * INTRO_MS;
  const room = SONG_MS - TAIL_MS - picks * PICK_MS - jokes;
  return Math.round(Math.max(SLIDE_MS_MIN, Math.min(SLIDE_MS_MAX, room / slides.length)));
}

/** A slide's entrance (rows, bars, counts) is over this long after its data shows. */
export const SETTLE_MS = 3400;
