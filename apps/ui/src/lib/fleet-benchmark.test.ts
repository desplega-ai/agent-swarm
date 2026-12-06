import { expect, test } from "bun:test";
import type { FleetBenchmarkResponse } from "@/api/types";
import { fleetCardMode } from "./fleet-benchmark";

const response = (state: FleetBenchmarkResponse["state"]): FleetBenchmarkResponse => ({
  state,
  local: null,
  minFinishedTasks: 10,
  generatedAt: null,
  comparisons: [],
});

const base = { benchmarkDismissed: false, inviteOpen: false, workflowRunsCompleted: 0 };

test("the card shows the benchmark when ready and progress under 10 tasks", () => {
  expect(fleetCardMode({ ...base, benchmark: response("ready") })).toBe("benchmark");
  expect(fleetCardMode({ ...base, benchmark: response("not_enough_tasks") })).toBe("progress");
});
