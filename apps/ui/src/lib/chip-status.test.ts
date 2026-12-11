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

  test("a legacy deferred row (deferredAt, no statusKind) reads as deferred", () => {
    const at = "2026-12-10T17:20:04.791Z";
    expect(taskChipStatus({ status: "completed", deferredAt: at })).toEqual({
      status: "waiting",
      label: "Deferred",
    });
    // A kind recorded since migration 345 wins over the timestamp.
    expect(
      variantOf(taskChipStatus({ status: "completed", statusKind: "agent", deferredAt: at })),
    ).toBe("done");
    expect(variantOf(taskChipStatus({ status: "failed", deferredAt: at }))).toBe("failed");
    expect(variantOf(taskChipStatus({ status: "completed" }))).toBe("done");
  });

  test("a deferral on a PR's CI or merge carries the wait for its mark; other waits fall back", () => {
    const pr = { kind: "event", source: "github", repo: "acme/widget", number: 7 } as const;
    const checks = taskChipStatus({
      status: "completed",
      statusKind: "deferred",
      deferredWait: { ...pr, event: "vcs.pr.checks_done" },
    });
    expect(checks).toEqual({ status: "waiting", label: "Waiting on CI · PR #7", wait: "checks" });
    const merged = taskChipStatus({
      status: "completed",
      deferredAt: "2026-12-10T17:20:04.791Z",
      deferredWait: { ...pr, event: "vcs.pr.merged" },
    });
    expect(merged).toEqual({
      status: "waiting",
      label: "Waiting for merge · PR #7",
      wait: "merged",
    });
    // Older rows without deferredWait: the raw label carries the PR.
    expect(
      taskChipStatus({
        status: "completed",
        statusKind: "deferred",
        output:
          "Waiting on vcs.pr.merged on github (repo=acme/widget, number=9) \u2014 or tomorrow at 00:20 at the latest",
      }).wait,
    ).toBe("merged");
    // A task wait and a non-PR event keep the generic waiting ring.
    for (const deferredWait of [
      { kind: "tasks" },
      { kind: "event", source: "linear", event: "issue.done" },
    ] as const) {
      expect(taskChipStatus({ status: "completed", statusKind: "deferred", deferredWait })).toEqual(
        {
          status: "waiting",
          label: "Deferred",
        },
      );
    }
  });

  test("PR waits and VCS states share one merge mark", async () => {
    const { VCS_STATE_LOOKS, WAIT_LOOKS } = await import("./status-marks");
    expect(WAIT_LOOKS.merged.icon).toBe(VCS_STATE_LOOKS.pull.merged?.icon as never);
    expect(WAIT_LOOKS.checks.icon).not.toBe(WAIT_LOOKS.merged.icon);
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
