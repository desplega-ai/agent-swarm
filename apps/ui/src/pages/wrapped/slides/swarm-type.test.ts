import { describe, expect, test } from "bun:test";
import type { SwarmWrapped } from "../types";
import { swarmType } from "./swarm-type";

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
  test("a day crew on chat with many models", () => {
    const type = swarmType(wrapped({ night: 1, day: 10, soloPct: 30, topShare: 30 }));
    expect(type?.code).toBe("DCTM");
    expect(type?.name).toBe("The Town Square");
  });
});
