import { expect, test } from "../fixtures";

// The sidebar shell header on a phone is one row: navigation, the title and one
// More actions button. The page description and the page's header actions open
// from that button's sheet instead of stacking extra header rows.
// happy-dom does no layout, so only a real browser proves it.

const definition = {
  layout: "sidebar",
  models: {},
  queries: {},
  defaultPage: "overview",
  pages: {
    overview: {
      title: "Overview",
      description: "Ticket volume, response times and the latest activity",
      icon: "activity",
      root: "body",
      headerActions: "actions",
      elements: {
        body: { type: "Text", props: { content: "body" } },
        actions: { type: "Stack", props: { direction: "row" }, children: ["refresh", "ask"] },
        refresh: { type: "Button", props: { label: "Refresh", variant: "outline" } },
        ask: { type: "Button", props: { label: "Ask swarm for weekly summary" } },
      },
    },
    tickets: {
      title: "Tickets",
      icon: "file-text",
      root: "t",
      elements: { t: { type: "Text", props: { content: "t" } } },
    },
  },
};

type Box = { name: string; x: number; y: number; right: number; bottom: number; width: number };

for (const width of [375, 320]) {
  test(`app shell header at ${width}px keeps title, navigation and every action visible`, async ({
    page,
    api,
    seed,
    clean,
  }) => {
    test.skip(!seed, "remote run without seed");
    const { app } = await api.post<{ app: { id: string } }>("/api/apps", {
      name: `e2e-shell-phone-${width}`,
      definition,
    });
    try {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(`/apps/${app.id}`);
      const header = page.getByTestId("app-shell-header");
      await expect(header.getByRole("button", { name: "More actions" })).toBeVisible();
      await expect(header.getByRole("button", { name: "Refresh" })).toHaveCount(0);
      const headerBox = await header.boundingBox();
      expect(headerBox?.height ?? 0, "header is one row").toBeLessThanOrEqual(56);

      const boxes: Box[] = await header.evaluate((el) =>
        Array.from(
          el.querySelectorAll<HTMLElement>(
            'h2, [data-testid="app-shell-actions"] button, [data-testid="app-shell-actions"] a, button[aria-label="App pages"]',
          ),
        ).map((node) => {
          const r = node.getBoundingClientRect();
          return {
            name: node.getAttribute("aria-label") || node.textContent?.trim() || node.tagName,
            x: r.x,
            y: r.y,
            right: r.right,
            bottom: r.bottom,
            width: r.width,
          };
        }),
      );
      const names = boxes.map((box) => box.name);
      expect(names).toEqual(expect.arrayContaining(["App pages", "Overview", "More actions"]));
      const title = boxes.find((box) => box.name === "Overview");
      expect(title?.width ?? 0, "title width").toBeGreaterThan(40);
      for (const box of boxes) {
        expect(box.x, `${box.name} left edge`).toBeGreaterThanOrEqual(0);
        expect(box.right, `${box.name} right edge`).toBeLessThanOrEqual(width);
      }
      // No two controls share pixels.
      for (const [i, a] of boxes.entries()) {
        for (const b of boxes.slice(i + 1)) {
          const overlap =
            a.x < b.right - 0.5 &&
            b.x < a.right - 0.5 &&
            a.y < b.bottom - 0.5 &&
            b.y < a.bottom - 0.5;
          expect(overlap, `${a.name} overlaps ${b.name}`).toBe(false);
        }
      }

      await header.getByRole("button", { name: "More actions" }).click();
      const sheet = page.getByTestId("app-shell-sheet-header");
      await expect(
        sheet.getByText("Ticket volume, response times and the latest activity"),
      ).toBeVisible();
      await expect(sheet.getByRole("button", { name: "Refresh" })).toBeVisible();
      await expect(
        sheet.getByRole("button", { name: "Ask swarm for weekly summary" }),
      ).toBeVisible();
      await clean.assertClean();
    } finally {
      await api.delete(`/api/apps/${app.id}`);
    }
  });
}
