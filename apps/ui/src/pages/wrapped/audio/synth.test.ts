import { describe, expect, test } from "bun:test";
import { renderTune } from "./synth";

const DESPLEGA = {
  tasksByMonth: [620, 1830, 3947, 3952, 5679, 5235, 4441, 5592, 9299, 16965, 22386, 1804],
  valueByMonth: [1819, 2018, 3591, 3540, 8617, 9970, 9041, 21796, 27038, 15569, 16696, 1318],
  tasksByHour: [
    2643, 2699, 2838, 2140, 4252, 3291, 1807, 2151, 2469, 3622, 3736, 4233, 4653, 4369, 4505, 5653,
    5336, 4134, 3688, 3001, 2989, 2483, 2468, 2590,
  ],
};
const RATE = 8000;
const LOOP_LEN = Math.round(12 * (60 / 108) * 4 * RATE);

function check(out: Float32Array) {
  expect(out).toBeInstanceOf(Float32Array);
  expect(out.length).toBe(LOOP_LEN);
  for (const v of out) {
    expect(Number.isFinite(v)).toBe(true);
    expect(Math.abs(v)).toBeLessThanOrEqual(1);
  }
}

describe("renderTune", () => {
  test("renders a finite, non-silent loop", () => {
    const out = renderTune(DESPLEGA, RATE);
    check(out);
    expect(out.some((v) => Math.abs(v) > 0.1)).toBe(true);
  });

  test("does not throw on all-zero, empty and null-value input", () => {
    check(
      renderTune(
        {
          tasksByMonth: Array(12).fill(0),
          valueByMonth: Array(12).fill(0),
          tasksByHour: Array(24).fill(0),
        },
        RATE,
      ),
    );
    check(renderTune({ tasksByMonth: [], valueByMonth: [], tasksByHour: [] }, RATE));
    check(renderTune({ ...DESPLEGA, valueByMonth: null }, RATE));
  });
});
