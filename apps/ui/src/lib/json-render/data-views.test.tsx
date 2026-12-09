import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, type ReactNode } from "react";

GlobalRegistrator.register();
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");

mock.module("@/components/shared/empty-state", () => ({
  EmptyState: ({ title }: { title: string }) => <div data-testid="empty-state">{title}</div>,
}));
mock.module("@/components/ui/button", () => require("../../components/ui/button"));
mock.module("@/components/ui/input", () => require("../../components/ui/input"));
mock.module("@/components/ui/popover", () => require("../../components/ui/popover"));
mock.module("@/components/ui/skeleton", () => require("../../components/ui/skeleton"));
mock.module("@/lib/utils", () => require("../utils"));

const { TimelineView } = await import("./data-views");
type TimelineProps = Parameters<typeof TimelineView>[0]["props"];

beforeEach(() => {
  document.body.innerHTML = "";
});

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

async function mountTimeline(props: Partial<TimelineProps>) {
  const selected: [unknown, number][] = [];
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <TimelineView
        props={{ timeField: "at", titleField: "title", ...props } as TimelineProps}
        onSelect={(row, index) => selected.push([row.title, index])}
        renderStatus={(value): ReactNode => <span data-testid="status">{value}</span>}
      />,
    ),
  );
  return { host, selected };
}

describe("Timeline", () => {
  const data = [
    { title: "deploy", at: "2026-11-02T10:00:00", status: "done", note: "v1.2" },
    { title: "rollback", at: "2026-11-03T10:00:00", status: "failed" },
  ];

  test("onSelect gets the row and its index in data", async () => {
    const { host, selected } = await mountTimeline({
      data,
      onSelect: [{ action: "app.refresh" }],
    } as Partial<TimelineProps>);
    await act(async () => {
      host
        .querySelector<HTMLButtonElement>('[data-testid="json-render-timeline-event"] button')
        ?.click();
    });
    expect(selected).toEqual([["rollback", 1]]);
  });

  // Classes only `@sm` (384px+) containers drop: below it a status must stay visible.
  const hiddenNarrow = (el: Element | null, stop: Element): boolean =>
    el !== null &&
    el !== stop &&
    (el.classList.contains("hidden") ||
      el.classList.contains("sr-only") ||
      hiddenNarrow(el.parentElement, stop));

  test.each([
    ["custom icon", { icon: "clock", tones: { done: "success", failed: "danger" } }],
    ["no tone map", {}],
    ["custom icon and no tone map", { icon: "clock" }],
  ])("a narrow pane keeps each status visible (%s)", async (_label, extra) => {
    const { host } = await mountTimeline({
      data,
      statusField: "status",
      ...extra,
    } as Partial<TimelineProps>);
    const visible = [...host.querySelectorAll('[data-testid="json-render-timeline-event"]')].map(
      (event) =>
        [...event.querySelectorAll('[data-testid="status"]')]
          .filter((pill) => !hiddenNarrow(pill, event))
          .map((pill) => pill.textContent),
    );
    expect(visible).toEqual([["failed"], ["done"]]);
  });
});
