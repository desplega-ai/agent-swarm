import { expect, test } from "../fixtures";

// A Kanban card with a long unbreakable value (a commit hash) stays inside its
// column. Radix ScrollArea's display:table wrapper grew to the hash's width, so
// the card ran past the column edge and was clipped. happy-dom does no layout,
// so only a real browser proves it.

const HASH = "784c3567eb9752cbefebfca3f5c1802b68bd0e4f9a1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f";

test("Kanban cards keep the column width with a long unbreakable value", async ({
  page,
  api,
  seed,
  clean,
}) => {
  test.skip(!seed, "remote run without seed");
  const { app } = await api.post<{ app: { id: string } }>("/api/apps", {
    name: "e2e-kanban-card-width",
    definition: {
      models: {},
      queries: {},
      defaultPage: "main",
      pages: {
        main: {
          root: "board",
          elements: {
            board: {
              type: "Kanban",
              props: {
                columnField: "stage",
                columns: ["open", "met"],
                titleField: "title",
                cardFields: [{ key: "check", label: "Last check" }],
                data: [
                  { id: "a", stage: "open", title: "Short goal", check: "ok" },
                  { id: "b", stage: "met", title: `Replay ${HASH}`, check: `5x replay (${HASH})` },
                ],
              },
            },
          },
        },
      },
    },
  });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/apps/${app.id}`);
    await expect(page.getByText("Short goal")).toBeVisible();
    const cards = await page.evaluate(() =>
      Array.from(
        document.querySelectorAll<HTMLElement>(
          '[data-testid="json-render-kanban"] [data-slot="card"]',
        ),
      ).map((card) => {
        const column = card.closest('[data-slot="scroll-area"]') as HTMLElement;
        return {
          cardRight: card.getBoundingClientRect().right,
          columnRight: column.getBoundingClientRect().right,
          overflow: card.scrollWidth - card.clientWidth,
        };
      }),
    );
    expect(cards).toHaveLength(2);
    for (const [i, card] of cards.entries()) {
      expect
        .soft(card.cardRight, `card ${i} right edge inside its column`)
        .toBeLessThanOrEqual(card.columnRight + 1);
      expect.soft(card.overflow, `card ${i} content overflow`).toBeLessThanOrEqual(1);
    }
    await clean.assertClean();
  } finally {
    await api.delete(`/api/apps/${app.id}`);
  }
});
