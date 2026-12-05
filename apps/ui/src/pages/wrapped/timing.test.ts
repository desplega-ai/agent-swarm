import { describe, expect, test } from "bun:test";
import { fitSlideMs, INTRO_MS, SLIDE_MS_MAX, SLIDE_MS_MIN, SONG_MS } from "./timing";

const slides = (n: number) => Array.from({ length: n }, () => ({ intro: true }));

describe("fitSlideMs", () => {
  test("a full story ends about ten seconds before the song does", () => {
    const ms = fitSlideMs(slides(19), 1);
    const story = 19 * (ms + INTRO_MS) + 10_000;
    expect(SONG_MS - story).toBeGreaterThan(9_000);
    expect(SONG_MS - story).toBeLessThan(11_000);
  });

  test("a short story keeps the calm pace", () => {
    expect(fitSlideMs(slides(6), 0)).toBe(SLIDE_MS_MAX);
    expect(fitSlideMs([], 0)).toBe(SLIDE_MS_MAX);
  });

  test("a long story speeds up, but not past the floor", () => {
    const ms = fitSlideMs(slides(22), 1);
    expect(ms).toBeLessThan(SLIDE_MS_MAX);
    expect(ms).toBeGreaterThanOrEqual(SLIDE_MS_MIN);
    expect(fitSlideMs(slides(40), 1)).toBe(SLIDE_MS_MIN);
  });
});
