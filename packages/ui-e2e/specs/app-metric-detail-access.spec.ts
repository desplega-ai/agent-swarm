import { devices } from "@playwright/test";
import { expect, test } from "../fixtures";

// A Metric keeps one line under its value: with a trend, the detail lives in
// the trend's tooltip; alone, a long detail ellipsizes. Hover is not enough:
// the hidden text must open by keyboard (Tab) and by a tap on a phone.

const LONG_DETAIL =
  "Counted once per pull request head commit across every repository the factory watches this week";

const definition = {
  models: {},
  queries: {},
  defaultPage: "main",
  pages: {
    main: {
      title: "Overview",
      root: "body",
      elements: {
        body: { type: "Stack", props: {}, children: ["start", "grid", "end"] },
        start: { type: "Button", props: { label: "Start", variant: "outline" } },
        grid: { type: "Grid", props: { columns: 3 }, children: ["trend", "long", "short"] },
        trend: {
          type: "Metric",
          props: {
            label: "Reviews",
            value: "42",
            detail: "one per PR head",
            trend: { direction: "up", label: "+12% vs prior 7d" },
          },
        },
        long: { type: "Metric", props: { label: "Heads", value: "17", detail: LONG_DETAIL } },
        short: { type: "Metric", props: { label: "Plain", value: "3", detail: "fits" } },
        end: { type: "Button", props: { label: "End", variant: "outline" } },
      },
    },
  },
};

const tip = (page: import("@playwright/test").Page) =>
  page.locator('[data-slot="tooltip-content"]');

async function withApp(
  api: { post<T>(p: string, b: unknown): Promise<T>; delete<T>(p: string): Promise<T> },
  name: string,
  run: (id: string) => Promise<void>,
) {
  const { app } = await api.post<{ app: { id: string } }>("/api/apps", { name, definition });
  try {
    await run(app.id);
  } finally {
    await api.delete(`/api/apps/${app.id}`);
  }
}

test("metric details open by keyboard: Tab reaches the trend and a clipped detail, skips a short one", async ({
  page,
  api,
  seed,
  clean,
}) => {
  test.skip(!seed, "remote run without seed");
  await withApp(api, "e2e-metric-keyboard", async (id) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`/apps/${id}`);
    await page.getByRole("button", { name: "Start" }).focus();

    await page.keyboard.press("Tab");
    await expect(page.locator(":focus")).toContainText("+12% vs prior 7d");
    await expect(tip(page)).toBeVisible();
    await expect(tip(page)).toContainText("one per PR head");

    await page.keyboard.press("Tab");
    await expect(page.locator(":focus")).toHaveText(LONG_DETAIL);
    // The trend's tip may still be fading out next to the new one.
    await expect(tip(page).filter({ hasText: LONG_DETAIL })).toBeVisible();

    // A detail that fits adds nothing, so it is no tab stop.
    await page.keyboard.press("Tab");
    await expect(page.locator(":focus")).toHaveText("End");
    await clean.assertClean();
  });
});

const { defaultBrowserType: _webkit, ...iPhone15 } = devices["iPhone 15"];

test.describe("on an emulated iPhone 15", () => {
  test.use(iPhone15);

  test("metric details open and close with a tap", async ({ page, api, seed, clean }) => {
    test.skip(!seed, "remote run without seed");
    await withApp(api, "e2e-metric-touch", async (id) => {
      await page.goto(`/apps/${id}`);
      const trend = page
        .locator('[data-slot="card"]')
        .getByText("+12% vs prior 7d", { exact: true });
      await trend.tap();
      await expect(tip(page)).toBeVisible();
      await expect(tip(page)).toContainText("+12% vs prior 7d · one per PR head");
      await trend.tap();
      await expect(tip(page)).toHaveCount(0);

      await page.getByText(LONG_DETAIL).tap();
      await expect(tip(page)).toBeVisible();
      await expect(tip(page)).toContainText(LONG_DETAIL);
      // A tap elsewhere (below: the tip sits above its tile) closes it.
      await page.getByText("fits", { exact: true }).tap();
      await expect(tip(page)).toHaveCount(0);
      await clean.assertClean();
    });
  });
});
