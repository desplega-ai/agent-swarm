import { describe, expect, test } from "bun:test";
import { navActivePath } from "./integrations-catalog";

describe("navActivePath", () => {
  test("maps integration detail pages to their Connect category page", () => {
    expect(navActivePath("/integrations/slack")).toBe("/integrations/channels");
    expect(navActivePath("/integrations/github")).toBe("/integrations/tools");
    expect(navActivePath("/integrations/forgejo")).toBe("/integrations/tools");
    expect(navActivePath("/integrations/anthropic")).toBe("/integrations/ai");
  });

  test("keeps nested run routes highlighted under their owning sidebar section", () => {
    expect(navActivePath("/workflow-runs/run-123")).toBe("/workflows");
    expect(navActivePath("/workflow-runs")).toBe("/workflows");
    expect(navActivePath("/script-runs/run-456")).toBe("/scripts");
    expect(navActivePath("/script-runs")).toBe("/scripts");
  });

  test("maps standalone Settings-shell routes back to Settings", () => {
    expect(navActivePath("/people")).toBe("/settings");
    expect(navActivePath("/people/unmapped")).toBe("/settings");
    expect(navActivePath("/people/user-1")).toBe("/settings");
    expect(navActivePath("/templates")).toBe("/settings");
    expect(navActivePath("/templates/tpl-1")).toBe("/settings");
    expect(navActivePath("/templates/tpl-1/history/2")).toBe("/settings");
    expect(navActivePath("/repos/repo-1")).toBe("/settings");
  });

  test("preserves standard routes and avoids partial segment prefix collisions", () => {
    expect(navActivePath("/")).toBe("/");
    expect(navActivePath("/schedules/sched-1")).toBe("/schedules/sched-1");
    expect(navActivePath("/workflows/wf-1")).toBe("/workflows/wf-1");
    expect(navActivePath("/people-other")).toBe("/people-other");
  });
});
