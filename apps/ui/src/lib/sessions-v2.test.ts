import { describe, expect, test } from "bun:test";
import type { AgentTask } from "../api/types";
import {
  closeAllPaneTabs,
  closeOtherPaneTabs,
  latestTask,
  NEW_SESSION_TAB,
  type Panes,
  replacePaneTab,
  sessionCostUsd,
} from "./sessions-v2";

/** Panes from a short form: `panes("a*,b", "c,d*")`. The star marks the focused tab. */
function panes(main: string, split = ""): Panes {
  const read = (list: string) => {
    const tabs = list ? list.split(",") : [];
    const focused = tabs.find((tab) => tab.endsWith("*"))?.slice(0, -1) ?? null;
    return { tabs: tabs.map((tab) => tab.replace("*", "")), focused };
  };
  const m = read(main);
  const s = read(split);
  return {
    tabs: m.tabs,
    focused: m.focused ?? m.tabs[0],
    split: s.tabs,
    splitFocused: s.focused ?? s.tabs[0] ?? null,
  };
}

describe("sessions v2 panes", () => {
  test("Send turns the New session tab into its session, in its pane", () => {
    expect(replacePaneTab(panes(`a,${NEW_SESSION_TAB}*,b`), NEW_SESSION_TAB, "c")).toEqual(
      panes("a,c*,b"),
    );
    expect(replacePaneTab(panes("a*", `b,${NEW_SESSION_TAB}*`), NEW_SESSION_TAB, "c")).toEqual(
      panes("a*", "b,c*"),
    );
    expect(replacePaneTab(panes("a*"), NEW_SESSION_TAB, "c")).toEqual(panes("a,c*"));
  });

  test("closeOtherPaneTabs keeps only the target tab in its pane and focuses it", () => {
    expect(closeOtherPaneTabs(panes("a*,b,c"), "b")).toEqual(panes("b*"));
    expect(closeOtherPaneTabs(panes("a*,b", "c*,d"), "b")).toEqual(panes("b*", "c*,d"));
    expect(closeOtherPaneTabs(panes("a*,b", "c*,d"), "d")).toEqual(panes("a*,b", "d*"));
    expect(closeOtherPaneTabs(panes("a*,b"), "missing")).toEqual(panes("a*,b"));
  });

  test("closeAllPaneTabs clears the pane and settles the remaining panes", () => {
    expect(closeAllPaneTabs(panes("a,b*,c"), 0)).toEqual(panes(`${NEW_SESSION_TAB}*`));
    expect(closeAllPaneTabs(panes("a*,b", "c,d*"), 0)).toEqual(panes("c,d*"));
    expect(closeAllPaneTabs(panes("a*,b", "c,d*"), 1)).toEqual(panes("a*,b"));
  });
});

describe("sessionCostUsd", () => {
  const task = (totalCostUsd?: number) => ({ totalCostUsd }) as AgentTask;

  test("totals every task in the chain, not only the root", () => {
    // The lead's root, two delegated worker tasks and a follow-up.
    const chain = [task(0.2051), task(0.5), task(0.25), task(0.335)];
    expect(sessionCostUsd(chain)).toBeCloseTo(1.2901, 6);
  });

  test("skips tasks without a cost and is null when none has one", () => {
    expect(sessionCostUsd([task(), task(0.1), task()])).toBeCloseTo(0.1, 6);
    expect(sessionCostUsd([task(), task()])).toBeNull();
    expect(sessionCostUsd([task(0)])).toBe(0);
  });
});

describe("latestTask", () => {
  const task = (id: string, parentTaskId: string | null, lastUpdatedAt: string, status: string) =>
    ({ id, parentTaskId, lastUpdatedAt, status }) as unknown as AgentTask;

  test("takes the latest update", () => {
    const root = task("r", null, "2026-10-21T10:00:00.000Z", "completed");
    const chain = [root, task("c", "r", "2026-10-21T11:00:00.000Z", "failed")];
    expect(latestTask({ root, chain }).id).toBe("c");
  });
});
