import { expect, test } from "../fixtures";

const LOADING_OVERLAY = ".ag-overlay-loading-wrapper";

test.use({ viewport: { width: 1440, height: 900 } });

// AG Grid draws the first rows a few frames after the data lands. On every
// animation frame until a row cell shows, the grid body must carry an overlay
// (loading or no-rows), never an empty table.
test("agents grid shows an overlay, not an empty body, until its rows draw", async ({
  page,
  seed,
  clean,
}) => {
  test.skip(!seed, "remote run without seed");
  await page.addInitScript((overlay) => {
    const probe = { frames: 0, blank: 0, done: false };
    Object.assign(window, { __gridProbe: probe });
    const visible = (el: Element | null) => !!el && el.getBoundingClientRect().height > 0;
    const tick = () => {
      if (visible(document.querySelector(".ag-center-cols-container .ag-row"))) {
        probe.done = true;
        return;
      }
      if (visible(document.querySelector(".ag-body"))) {
        probe.frames++;
        const overlays = document.querySelectorAll(`${overlay}, .ag-overlay-no-rows-wrapper`);
        if (!Array.from(overlays).some(visible)) probe.blank++;
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, LOADING_OVERLAY);

  await page.goto("/agents");
  await expect(page.locator('.ag-cell[col-id="name"]', { hasText: "e2e-lead" })).toBeVisible();
  const probe = await page.evaluate(
    () => (window as unknown as { __gridProbe: { blank: number; done: boolean } }).__gridProbe,
  );
  expect(probe.done).toBe(true);
  expect(probe.blank).toBe(0);
  await expect(page.locator(LOADING_OVERLAY)).toBeHidden();

  await clean.assertClean();
});

// A quick filter that hides every row draws none, so the first-rows wait must
// end on the filtered model and show the empty state instead of loading forever.
test("a quick filter that matches nothing shows the empty state", async ({
  page,
  seed,
  clean,
}) => {
  test.skip(!seed, "remote run without seed");
  await page.goto("/skills?search=e2e-no-such-skill-zz");
  await expect(page.getByText("No skills found")).toBeVisible();
  await expect(page.locator(LOADING_OVERLAY)).toBeHidden();

  await clean.assertClean();
});
