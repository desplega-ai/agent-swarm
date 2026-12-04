import { describe, expect, test } from "bun:test";
import type { SfxName } from "./index";
import { renderSfx } from "./synth";

const NAMES: SfxName[] = ["tick", "print", "reveal", "fanfare"];

describe("renderSfx", () => {
  test.each(NAMES)("%s is finite, in range and not silent", (name) => {
    const out = renderSfx(name);
    expect(out.length).toBeGreaterThan(0);
    let peak = 0;
    for (const v of out) {
      expect(Number.isFinite(v)).toBe(true);
      peak = Math.max(peak, Math.abs(v));
    }
    expect(peak).toBeLessThanOrEqual(1);
    expect(peak).toBeGreaterThan(0.05);
  });
});
