import { describe, expect, test } from "bun:test";
import { scheduleAttempts } from "./index.ts";

const a = (scenarioId: string, configId: string, attemptIndex: number) => ({
  scenarioId,
  configId,
  attemptIndex,
});

describe("scheduleAttempts", () => {
  test("public scenarios before held-out ones, round-robin by attempt index inside each", () => {
    // Default classifier and real suite ids: capability-routing and delegation-chain
    // are held out and sort before the public sql-audit and tool-routing.
    const order = scheduleAttempts([
      a("delegation-chain", "c1", 0),
      a("delegation-chain", "c1", 1),
      a("tool-routing", "c2", 1),
      a("capability-routing", "c1", 0),
      a("sql-audit", "c1", 1),
      a("tool-routing", "c1", 0),
      a("sql-audit", "c1", 0),
    ]).map((x) => `${x.scenarioId}/${x.configId}#${x.attemptIndex}`);
    expect(order).toEqual([
      "sql-audit/c1#0",
      "tool-routing/c1#0",
      "sql-audit/c1#1",
      "tool-routing/c2#1",
      "capability-routing/c1#0",
      "delegation-chain/c1#0",
      "delegation-chain/c1#1",
    ]);
  });
});
