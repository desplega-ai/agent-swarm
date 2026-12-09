import { expect, test } from "../fixtures";

// The sidebar's app block and the page header share one bottom border line,
// also when the header's actions wrap to a second row (1024px) and when they
// fit one row (1440px). happy-dom does no layout, so only a real browser proves it.

const definition = {
  layout: "sidebar",
  models: {},
  queries: {},
  defaultPage: "skills",
  pages: {
    skills: {
      title: "Skills",
      description: "Usage and review state",
      icon: "sparkles",
      root: "body",
      headerActions: "actions",
      elements: {
        body: { type: "Text", props: { content: "body" } },
        actions: {
          type: "Stack",
          props: { direction: "row" },
          children: ["updated", "refresh", "ask"],
        },
        updated: { type: "Text", props: { content: "Updated 2 minutes ago" } },
        refresh: { type: "Button", props: { label: "Refresh", variant: "outline" } },
        ask: { type: "Button", props: { label: "Ask swarm for a skills review" } },
      },
    },
    other: {
      title: "Other",
      icon: "file-text",
      root: "t",
      elements: { t: { type: "Text", props: { content: "t" } } },
    },
  },
};

for (const { width, wraps } of [
  { width: 1024, wraps: true },
  { width: 1440, wraps: false },
]) {
  test(`app shell at ${width}px: sidebar app block and header end on one line`, async ({
    page,
    api,
    seed,
    clean,
  }) => {
    test.skip(!seed, "remote run without seed");
    const { app } = await api.post<{ app: { id: string } }>("/api/apps", {
      name: `e2e-shell-align-${width}`,
      definition,
    });
    try {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`/apps/${app.id}`);
      const header = page.getByTestId("app-shell-header");
      const brand = page.getByTestId("app-shell-app");
      await expect(
        header.getByRole("button", { name: "Ask swarm for a skills review" }),
      ).toBeVisible();
      await expect(brand).toBeVisible();

      const headerBox = await header.boundingBox();
      const brandBox = await brand.boundingBox();
      if (!headerBox || !brandBox) throw new Error("no layout boxes");
      // Positive control: the case under test really happens at this width.
      if (wraps) expect(headerBox.height, "header wraps to two rows").toBeGreaterThan(60);
      else expect(headerBox.height, "header fits one row").toBeLessThan(60);
      expect(
        Math.abs(brandBox.y + brandBox.height - (headerBox.y + headerBox.height)),
        `brand bottom ${brandBox.y + brandBox.height} vs header bottom ${headerBox.y + headerBox.height}`,
      ).toBeLessThanOrEqual(0.5);
      await clean.assertClean();
    } finally {
      await api.delete(`/api/apps/${app.id}`);
    }
  });
}
