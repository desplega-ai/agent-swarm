import { expect, test } from "../fixtures";

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

test("a tap that closes a menu presses nothing else", async ({ page }) => {
  // Without the search, tasks of other tests on this worker can push it off the page.
  await page.goto("/tasks?search=e2e+failed+task");
  const task = page.getByText("e2e failed task", { exact: true });
  await expect(task).toBeVisible();
  const { x, y, width, height } = (await task.boundingBox())!;
  const tapOnTask = () => page.touchscreen.tap(x + width / 2, y + height / 2);

  const menus = [
    { button: page.getByRole("button", { name: "Tasks", exact: true }), role: "menu" },
    { button: page.getByRole("combobox", { name: "Rows per page" }), role: "listbox" },
  ] as const;
  for (const { button, role } of menus) {
    await button.tap();
    const menu = page.getByRole(role);
    await expect(menu).toBeVisible();
    await tapOnTask();
    await expect(menu).toHaveCount(0);
    await expect(page).toHaveURL(/\/tasks\?/);
    // Safari would draw a focus ring around it.
    await expect(button).not.toBeFocused();
  }

  // The next tap is a new one.
  await tapOnTask();
  await expect(page).toHaveURL(/\/tasks\/.+/);
});
