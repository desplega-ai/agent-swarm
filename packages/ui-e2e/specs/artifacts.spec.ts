import { randomUUID } from "node:crypto";
import { expect, test } from "../fixtures";

test("@local Artefatos opens an agent delivery safely and links to its session", async ({
  page,
  swarm,
  api,
  seed,
}) => {
  const name = `report-${randomUUID()}.html`;
  const task = await api.post<{ id: string }>("/api/tasks", {
    task: "Artifact test",
    source: "ui",
    requestedByUserId: seed!.user.id,
  });
  const html = "<script>document.body.replaceChildren()</script>";
  const upload = await fetch(`${swarm.apiUrl}/api/fs/tasks/${task.id}/files?name=${name}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${swarm.apiKey}`,
      "X-Agent-ID": seed!.agents.workerA,
      "Content-Type": "text/html",
    },
    body: html,
  });
  expect(upload.status).toBe(201);
  await page.goto("/");
  await page.getByRole("link", { name: "Artefatos", exact: true }).click();
  const search = page.getByPlaceholder("Search by filename");
  await search.fill(randomUUID());
  await expect(page.getByText("No matching files.")).toBeVisible();
  await search.fill(name);
  const item = page.getByRole("listitem").filter({ hasText: name });
  await expect(item).toBeVisible();
  await item.getByText("Preview text").click();
  await expect(item.locator("pre")).toHaveText(html);
  const download = page.waitForEvent("download");
  await item.getByText("Download").click();
  expect((await download).suggestedFilename()).toBe(name);
  await page.setViewportSize({ width: 375, height: 800 });
  await expect(item).toBeVisible();
  expect(await page.evaluate(() => document.body.scrollWidth)).toBeLessThanOrEqual(375);
  await item.locator('a[href^="/sessions/"]').click();
  await expect(page).toHaveURL(new RegExp(`/sessions/${task.id}`));
});
