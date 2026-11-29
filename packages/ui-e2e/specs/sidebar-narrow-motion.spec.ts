import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";

// The narrow layout (under 768px) renders the sidebar as a sheet. A keyboard
// open or close (Ctrl+B, Escape) lands in one frame; a pointer open or close
// (the trigger, the backdrop) keeps the slide (DESIGN.md § Motion). Each test
// records the CSS animations that start on the panel and on its backdrop, so
// it fails if the `[data-sheet-instant]` rule or either dismissal handler in
// sidebar.tsx goes away. The pointer paths also sample the panel's left edge
// every frame, so they fail if the slide classes go away and the panel only
// fades in place.
test.use({ viewport: { width: 740, height: 900 } });

const PANEL = '[data-slot="sidebar"][data-mobile="true"]';
const BACKDROP = '[data-slot="sheet-overlay"]';

/** Starts a fresh log of `<panel|backdrop>:<keyframes>` for every animation that
 * starts, and of the panel's left edge on every frame it is mounted. */
async function recordAnimations(page: Page) {
  await page.evaluate(
    ([panel, backdrop]) => {
      const w = window as unknown as {
        __sheetAnims: string[];
        __sheetLefts: number[];
        __sheetRecorder?: boolean;
      };
      w.__sheetAnims = [];
      w.__sheetLefts = [];
      if (w.__sheetRecorder) return;
      w.__sheetRecorder = true;
      const sample = () => {
        const el = document.querySelector(panel);
        if (el) w.__sheetLefts.push(el.getBoundingClientRect().left);
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
      document.addEventListener(
        "animationstart",
        (event) => {
          const target = event.target as Element;
          const who = target.matches(panel)
            ? "panel"
            : target.matches(backdrop)
              ? "backdrop"
              : null;
          if (who) w.__sheetAnims.push(`${who}:${event.animationName}`);
        },
        true,
      );
    },
    [PANEL, BACKDROP],
  );
}

async function recorded(page: Page): Promise<string[]> {
  // A started animation fires `animationstart` within a frame or two; wait past that.
  await page.waitForTimeout(400);
  return page.evaluate(() => (window as unknown as { __sheetAnims: string[] }).__sheetAnims);
}

/** The leftmost the panel's edge sat in any frame since `recordAnimations`. At
 * rest it is 0; the slide starts or ends it a full panel width (288px) off-screen. */
async function leftmostPanelEdge(page: Page): Promise<number> {
  return page.evaluate(() =>
    Math.min(...(window as unknown as { __sheetLefts: number[] }).__sheetLefts),
  );
}

async function open(page: Page, how: "keyboard" | "pointer") {
  await recordAnimations(page);
  if (how === "keyboard") await page.keyboard.press("Control+b");
  else await page.locator('[data-sidebar="trigger"]').click();
  await expect(page.locator(PANEL)).toBeVisible();
  return recorded(page);
}

async function closed(page: Page) {
  await expect(page.locator(PANEL)).toHaveCount(0);
  await expect(page.locator(BACKDROP)).toHaveCount(0);
  return recorded(page);
}

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await expect(page.locator('[data-sidebar="trigger"]')).toBeVisible();
});

test("Ctrl+B opens and closes the narrow sidebar with no panel or backdrop animation", async ({
  page,
}) => {
  expect(await open(page, "keyboard")).toEqual([]);
  await recordAnimations(page);
  await page.keyboard.press("Control+b");
  expect(await closed(page)).toEqual([]);
});

test("a tap opens with the slide, then Escape closes in one frame", async ({ page }) => {
  // Positive control: the recorder sees the pointer open's slide and fade.
  expect((await open(page, "pointer")).sort()).toEqual(["backdrop:enter", "panel:enter"]);
  // The panel travels in from the left, not only fades in place.
  expect(await leftmostPanelEdge(page)).toBeLessThan(-100);
  await recordAnimations(page);
  // The first Escape can land on a focus tooltip inside the sheet; the sheet closes on the next.
  for (let i = 0; i < 3 && (await page.locator(PANEL).count()) > 0; i++) {
    await page.keyboard.press("Escape");
    await page.waitForTimeout(100);
  }
  expect(await closed(page)).toEqual([]);
});

test("Ctrl+B opens in one frame, then a tap on the backdrop slides it closed", async ({ page }) => {
  expect(await open(page, "keyboard")).toEqual([]);
  await recordAnimations(page);
  // Right of the 288px panel, on the backdrop.
  await page.mouse.click(600, 450);
  expect((await closed(page)).sort()).toEqual(["backdrop:exit", "panel:exit"]);
  // The panel travels out to the left, not only fades in place.
  expect(await leftmostPanelEdge(page)).toBeLessThan(-100);
});
