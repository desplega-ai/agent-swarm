import { expect, type Locator, type Page } from "@playwright/test";

/** One finger on a row, `left` px from its start. */
async function fingerOn(page: Page, row: Locator, left: number) {
  const { x, y, height } = (await row.boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  const send = (type: "touchStart" | "touchMove", dx = 0) =>
    cdp.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: [{ x: x + left + dx, y: y + height / 2 }],
    });
  await send("touchStart");
  return {
    move: (dx: number) => send("touchMove", dx),
    leave: async () => {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await cdp.detach();
    },
  };
}

/** A finger moves a row sideways. `isOver` runs before it leaves the screen. */
export async function swipe(page: Page, row: Locator, by: number, isOver?: () => Promise<void>) {
  // A row on its way back from the swipe before does not hear a finger.
  await expect(row.locator("> *").last()).toHaveCSS("transition-property", "none");
  const finger = await fingerOn(page, row, 180);
  for (let step = 1; step <= 6; step += 1) await finger.move((by * step) / 6);
  await isOver?.();
  await finger.leave();
}

/** A finger stays on a row until `isHeld`. At the bottom of the screen, Done comes up under it. */
export async function hold(page: Page, row: Locator, isHeld: () => Promise<void>) {
  const finger = await fingerOn(page, row, 50);
  await isHeld();
  await finger.leave();
}
