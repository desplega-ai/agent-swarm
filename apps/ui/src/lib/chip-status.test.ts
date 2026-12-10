import { describe, expect, mock, test } from "bun:test";

// The root `bun test` does not resolve the UI's `@/` alias; the status icon needs only `cn`.
mock.module("@/lib/utils", () => require(Bun.resolveSync("./utils", import.meta.dir)));

const { approvalChipStatus, plain, scheduleChipStatus, taskChipStatus } = await import(
  "./chip-status"
);
const { taskStatusVariant } = await import("../components/shared/task-status-icon");

const variantOf = (status: { status: string } | undefined) =>
  status ? taskStatusVariant(status.status) : null;

describe("link chip status", () => {
  test("every task status maps to a lifecycle icon and a label", () => {
    const cases = [
      ["pending", "pending", "Pending"],
      ["in_progress", "active", "In progress"],
      ["paused", "paused", "Paused"],
      ["completed", "done", "Completed"],
      ["failed", "failed", "Failed"],
      ["cancelled", "cancelled", "Cancelled"],
    ] as const;
    for (const [status, variant, label] of cases) {
      const chip = taskChipStatus({ status });
      expect(variantOf(chip)).toBe(variant);
      expect(chip.label).toBe(label);
    }
  });

  test("a deferred task reads as waiting, not completed", () => {
    const deferred = taskChipStatus({ status: "completed", statusKind: "deferred" });
    expect(deferred).toEqual({ status: "waiting", label: "Deferred" });
    expect(variantOf(deferred)).toBe("waiting");
    expect(variantOf(taskChipStatus({ status: "completed", statusKind: "agent" }))).toBe("done");
  });

  test("workflow and script run statuses map to lifecycle icons", () => {
    expect(variantOf(plain("running"))).toBe("active");
    expect(variantOf(plain("waiting"))).toBe("waiting");
    expect(variantOf(plain("skipped"))).toBe("skipped");
    expect(variantOf(plain("aborted_limit"))).toBe("warning");
  });

  test("a pending approval waits on review; resolved ones keep their status", () => {
    const pending = approvalChipStatus({ status: "pending" });
    expect(pending).toEqual({ status: "reviewing", label: "Waiting for approval" });
    expect(variantOf(pending)).toBe("review");
    expect(variantOf(approvalChipStatus({ status: "approved" }))).toBe("done");
    expect(variantOf(approvalChipStatus({ status: "rejected" }))).toBe("failed");
    expect(variantOf(approvalChipStatus({ status: "timeout" }))).toBe("warning");
    expect(variantOf(approvalChipStatus({ status: "cancelled" }))).toBe("cancelled");
  });

  test("only a paused schedule gets a status", () => {
    expect(scheduleChipStatus({ enabled: true })).toBeUndefined();
    expect(scheduleChipStatus({ enabled: false })).toEqual({
      status: "paused",
      label: "Paused schedule",
    });
  });
});
