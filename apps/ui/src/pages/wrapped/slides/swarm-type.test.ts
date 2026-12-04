import { describe, expect, test } from "bun:test";
import type { SwarmWrapped } from "../types";
import {
  meterPosition,
  nightShare,
  nightTasks,
  swarmType,
  TYPE_BARS,
  TYPE_LINES,
  TYPE_NAMES,
} from "./swarm-type";

/** 24 hours: `night` tasks in each of hours 0 to 6, `day` in each of the others. */
function hours(night: number, day: number): number[] {
  return Array.from({ length: 24 }, (_, h) => (h < 7 ? night : day));
}

interface Synthetic {
  night?: number;
  day?: number;
  soloPct?: number | null;
  people?: number;
  totalTasks?: number;
  scheduled?: number;
  workflow?: number;
  humanFreePct?: number | null;
  topShare?: number | null;
  withShip?: boolean;
}

function wrapped(s: Synthetic = {}): SwarmWrapped {
  const total = s.totalTasks ?? 1000;
  return {
    rhythm: {
      tasksByHour: hours(s.night ?? 1, s.day ?? 10),
      humanFreePct: s.humanFreePct ?? null,
    },
    together: s.soloPct == null ? null : { soloPct: s.soloPct },
    climb: { totalTasks: total, people: s.people ?? 4 },
    shipLog:
      s.withShip === false
        ? null
        : {
            delivered: 1,
            items: [
              { id: "scheduled-runs", count: s.scheduled ?? 0 },
              { id: "workflow-tasks", count: s.workflow ?? 0 },
            ],
          },
    models: s.topShare == null ? null : { top: [{ sharePct: s.topShare }] },
  } as unknown as SwarmWrapped;
}

describe("swarmType", () => {
  test("every code has a short name", () => {
    const codes: string[] = [];
    for (const a of ["N", "D"])
      for (const b of ["S", "C"])
        for (const c of ["T", "A"]) for (const d of ["O", "M"]) codes.push(a + b + c + d);
    expect(Object.keys(TYPE_NAMES).sort()).toEqual(codes.sort());
    for (const name of Object.values(TYPE_NAMES)) {
      expect(name.split(" ").length).toBeLessThanOrEqual(3);
    }
    // One short line each, and no em dash.
    expect(Object.keys(TYPE_LINES).sort()).toEqual(codes.sort());
    for (const line of Object.values(TYPE_LINES)) {
      expect(line.split(" ").length).toBeLessThanOrEqual(11);
      expect(line).not.toContain("\u2014");
    }
  });

  test("a day crew on chat with many models", () => {
    const type = swarmType(wrapped({ night: 1, day: 10, soloPct: 30, topShare: 30 }));
    expect(type?.code).toBe("DCTM");
    expect(type?.name).toBe("The Town Square");
  });

  test("a night factory: night work, a crew, automation, one model", () => {
    const type = swarmType(
      wrapped({ night: 10, day: 5, soloPct: 20, scheduled: 300, workflow: 200, topShare: 80 }),
    );
    expect(type?.code).toBe("NCAO");
    expect(type?.name).toBe("The Night Factory");
  });

  test("each bar is inclusive", () => {
    // 20% night: 7n / (7n + 17d) = 0.2 at n = 17, d = 28.
    expect(nightShare(hours(17, 28))).toBeCloseTo(20, 5);
    const type = swarmType(
      wrapped({ night: 17, day: 28, soloPct: 50, scheduled: 330, topShare: 50 }),
    );
    expect(type?.code).toBe("NSTO");
  });

  test("automation falls back to tasks with no human when the ship log is missing", () => {
    const type = swarmType(
      wrapped({ withShip: false, humanFreePct: 60, soloPct: 80, topShare: 70 }),
    );
    expect(type?.code).toBe("DSAO");
  });

  test("without Slack, one person in the year is solo, more is a crew", () => {
    expect(swarmType(wrapped({ soloPct: null, people: 1, topShare: 70 }))?.code).toBe("DSTO");
    expect(swarmType(wrapped({ soloPct: null, people: 3, topShare: 70 }))?.code).toBe("DCTO");
  });

  test("null when an axis has no number", () => {
    expect(swarmType(wrapped({ soloPct: 50, topShare: null }))).toBeNull();
  });
});

describe("meterPosition", () => {
  test("the bar sits in the middle, the ends at 0 and 1", () => {
    const { bar, max } = TYPE_BARS.night;
    expect(meterPosition(bar, bar, max)).toBe(0.5);
    expect(meterPosition(max, bar, max)).toBe(0);
    expect(meterPosition(100, bar, max)).toBe(0);
    expect(meterPosition(0, bar, max)).toBe(1);
  });
});

describe("nightTasks", () => {
  test("counts hours 0 to 6", () => {
    expect(nightTasks(hours(2, 5))).toBe(14);
    expect(nightTasks([1, 2])).toBeNull();
  });
});
