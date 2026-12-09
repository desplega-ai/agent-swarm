import { expect, test } from "../fixtures";

// Phone layout fixes apply below 768px only. A Metric in a row Stack keeps its
// intrinsic width at every viewport; a Metric in a 6-column Grid keeps its icon
// chip on a desktop and wraps its label in a two-column phone grid; a centered
// collapsible row stays centered from 768px; the clamped app description fades
// from 768px; a Grid in a row Stack keeps its cells' intrinsic width. happy-dom
// does no layout, so only a real browser proves it.

// Long enough to pass the 3-line clamp even at 1280px.
const DESCRIPTION = Array(4)
  .fill(
    "Weekly view of the review factory: every pull request head the swarm reviewed, how long each review took, which repositories had the most findings, and what the reviewers flagged as blocking across the week.",
  )
  .join(" ");

const definition = {
  models: {},
  queries: {},
  defaultPage: "main",
  pages: {
    main: {
      title: "Overview",
      root: "body",
      elements: {
        body: { type: "Stack", props: {}, children: ["row", "centered", "grid", "gridRow"] },
        // B9: a Grid in a row Stack sizes to its content; a size container on
        // its cells zeroed that width and overlapped the labels.
        gridRow: { type: "Stack", props: { direction: "row" }, children: ["costGrid", "forecast"] },
        costGrid: { type: "Grid", props: { columns: 2 }, children: ["costA", "costB"] },
        costA: { type: "Text", props: { content: "Marketing expenses" } },
        costB: { type: "Text", props: { content: "Engineering expenses" } },
        forecast: { type: "Text", props: { content: "Forecast" } },
        row: { type: "Stack", props: { direction: "row" }, children: ["rowMetric", "rowText"] },
        rowMetric: {
          type: "Metric",
          props: { label: "Completed reviews", value: "42", icon: "activity" },
        },
        rowText: { type: "Text", props: { content: "Row sibling text" } },
        centered: {
          type: "Stack",
          props: { direction: "row", align: "center", collapseBelow: "lg" },
          children: ["centeredText", "centeredButton"],
        },
        centeredText: { type: "Text", props: { content: "Centered row text" } },
        centeredButton: { type: "Button", props: { label: "Centered action", variant: "outline" } },
        grid: {
          type: "Grid",
          props: { columns: { base: 2, md: 6 } },
          children: ["g1", "g2", "g3", "g4", "g5", "g6"],
        },
        ...Object.fromEntries(
          [1, 2, 3, 4, 5, 6].map((n) => [
            `g${n}`,
            {
              type: "Metric",
              props: { label: `Reviews needing follow-up ${n}`, value: `${n}`, icon: "activity" },
            },
          ]),
        ),
      },
    },
  },
};

type Probe = {
  rowMetricWidth: number;
  rowGridCellWidth: number;
  rowGridOverlap: boolean;
  rowAlign: string;
  gridChipWidth: number;
  gridLabelCut: boolean;
  descMask: string;
};

function probe(): Probe {
  const cardOf = (text: string) =>
    Array.from(document.querySelectorAll("p, span"))
      .find((el) => el.textContent?.trim() === text)
      ?.closest('[data-slot="card"]') as HTMLElement;
  const textEl = (text: string) =>
    Array.from(document.querySelectorAll<HTMLElement>("p, span, div")).find(
      (el) => el.childElementCount === 0 && el.textContent?.trim() === text,
    ) as HTMLElement;
  const gridCard = cardOf("Reviews needing follow-up 1");
  const chip = gridCard.querySelector<HTMLElement>("div.rounded-md:has(> svg)");
  const label = Array.from(gridCard.querySelectorAll<HTMLElement>("span")).find(
    (el) => el.textContent === "Reviews needing follow-up 1",
  ) as HTMLElement;
  // The centered Stack is the nearest flex ancestor holding both of its children.
  let row = textEl("Centered row text").parentElement as HTMLElement;
  while (!row.textContent?.includes("Centered action")) row = row.parentElement as HTMLElement;
  const desc = Array.from(document.querySelectorAll<HTMLElement>("p")).find((el) =>
    el.textContent?.startsWith("Weekly view of the review factory"),
  ) as HTMLElement;
  const costA = textEl("Marketing expenses").getBoundingClientRect();
  const costB = textEl("Engineering expenses").getBoundingClientRect();
  const cell = textEl("Marketing expenses").closest(".grid > *") as HTMLElement;
  return {
    rowGridCellWidth: cell.getBoundingClientRect().width,
    // Below 640px the two columns stack, so overlap means the boxes intersect.
    rowGridOverlap:
      costA.right > costB.left + 1 &&
      costB.right > costA.left + 1 &&
      costA.bottom > costB.top + 1 &&
      costB.bottom > costA.top + 1,
    rowMetricWidth: cardOf("Completed reviews").getBoundingClientRect().width,
    rowAlign: getComputedStyle(row).alignItems,
    gridChipWidth: chip ? chip.getBoundingClientRect().width : 0,
    gridLabelCut: label.scrollWidth > label.clientWidth + 1,
    descMask: getComputedStyle(desc.parentElement?.parentElement as HTMLElement).maskImage,
  };
}

for (const { width, phone } of [
  { width: 393, phone: true },
  { width: 900, phone: false },
  { width: 1280, phone: false },
]) {
  test(`app layout at ${width}px: row Metric keeps its width, phone-only reflow`, async ({
    page,
    api,
    seed,
    clean,
  }) => {
    test.skip(!seed, "remote run without seed");
    const { app } = await api.post<{ app: { id: string } }>("/api/apps", {
      name: `e2e-phone-scope-${width}`,
      description: DESCRIPTION,
      definition,
    });
    try {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`/apps/${app.id}`);
      // Not "Completed reviews": the collapsed tile (B7) is the thing under test.
      await expect(page.getByText("Row sibling text")).toBeVisible();
      await expect(page.getByText("Reviews needing follow-up 6")).toBeVisible();
      await expect(page.getByText("Forecast", { exact: true })).toBeVisible();
      const got = await page.evaluate(probe);
      // One soft check per property, so a red run names every regression.

      // B7: size containment on the tile zeroed its intrinsic width in a row.
      expect.soft(got.rowMetricWidth, "row Metric width").toBeGreaterThan(120);
      // B9: the first cell of a Grid in a row Stack was 0px wide.
      expect.soft(got.rowGridCellWidth, "row Grid cell width").toBeGreaterThan(100);
      expect.soft(got.rowGridOverlap, "row Grid labels overlap").toBe(false);
      if (phone) {
        expect.soft(got.rowAlign, "collapsed row on a phone").toBe("flex-start");
        expect
          .soft(got.gridChipWidth, "narrow phone tile swaps the chip for an inline icon")
          .toBe(0);
        expect.soft(got.gridLabelCut, "narrow phone tile wraps its label").toBe(false);
        expect.soft(got.descMask, "phone description has no fade").toBe("none");
      } else {
        expect.soft(got.rowAlign, "author's align from 768px").toBe("center");
        expect.soft(got.gridChipWidth, "desktop tile keeps its icon chip").toBeGreaterThan(0);
        expect.soft(got.descMask, "clamped description fades from 768px").toContain("gradient");
      }
      await clean.assertClean();
    } finally {
      await api.delete(`/api/apps/${app.id}`);
    }
  });
}
