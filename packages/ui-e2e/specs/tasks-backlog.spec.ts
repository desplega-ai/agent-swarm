import { expect, test } from "../fixtures";

const BACKLOG_PROMPT = "e2e parked backlog task";

test.use({ viewport: { width: 1600, height: 900 } });

test("Backlog is a Status filter option and keeps its board column off-page", async ({
  page,
  api,
  seed,
}) => {
  test.skip(!seed, "remote run without seed");
  await api.post("/api/tasks", {
    task: BACKLOG_PROMPT,
    source: "ui",
    status: "backlog",
    requestedByUserId: seed!.user.id,
  });

  // `?status=backlog` lists the task and the select shows the active value.
  await page.goto("/tasks?status=backlog");
  await expect(page.getByRole("row", { name: new RegExp(BACKLOG_PROMPT) })).toBeVisible();
  await page
    .getByRole("button", { name: /filters/i })
    .first()
    .click();
  await expect(page.getByRole("combobox").filter({ hasText: "Backlog" }).first()).toBeVisible();
  if (process.env.SHOTS_DIR) await page.screenshot({ path: `${process.env.SHOTS_DIR}/filter.png` });

  // A search that excludes the backlog task still keeps the Backlog column.
  await page.goto(`/tasks?view=board&search=${encodeURIComponent("e2e in-progress task")}`);
  const board = page.getByTestId("tasks-kanban");
  await expect(board.getByText("BACKLOG")).toBeVisible();
  if (process.env.SHOTS_DIR) await page.screenshot({ path: `${process.env.SHOTS_DIR}/board.png` });
});
