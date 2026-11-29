import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";

interface Profile {
  name: string;
  model: string;
  effort: string | null;
  seed?: { state?: string; defaults?: Record<string, unknown> } | null;
}

/** Pick the first catalog model that matches `search` (a family name such as "opus"). */
async function pickModel(page: Page, search: string) {
  await page.getByRole("dialog").getByRole("combobox", { name: "Model", exact: false }).click();
  await page.getByPlaceholder("Search or enter a model ID...").fill(search);
  // Skip the creatable "Use <search>" entry: pick a real catalog row.
  await page.getByRole("option").filter({ hasText: search, hasNotText: /^Use / }).first().click();
}

function profileRow(page: Page, name: string) {
  return page.getByRole("row").filter({ has: page.getByText(name, { exact: true }) });
}

test("model profiles: create, edit and delete a profile; edit and reset a seed", async ({
  page,
  api,
  clean,
}) => {
  const name = `claude-test-${Date.now()}`;
  const smart = await api.get<Profile>("/api/model-profiles/claude-smart");
  expect(smart.seed?.state).toBe("default");
  let created = false;
  try {
    await page.goto("/settings/models");
    await expect(
      profileRow(page, "claude-smart").getByText("Default", { exact: true }),
    ).toBeVisible();

    await page.getByRole("button", { name: "New profile", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox", { name: "Name", exact: false }).fill(name);
    await pickModel(page, "opus");
    await dialog.getByRole("combobox", { name: "Reasoning effort", exact: true }).click();
    await page.getByRole("option", { name: "High", exact: true }).click();
    await dialog.getByRole("button", { name: "Create profile", exact: true }).click();
    await expect(dialog).not.toBeVisible();
    created = true;
    expect(await api.get<Profile>(`/api/model-profiles/${name}`)).toMatchObject({
      model: expect.stringContaining("opus"),
      effort: "high",
      seed: null,
    });

    await profileRow(page, name).getByText(name, { exact: true }).click();
    await pickModel(page, "sonnet");
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(dialog).not.toBeVisible();
    await expect
      .poll(async () => (await api.get<Profile>(`/api/model-profiles/${name}`)).model)
      .toContain("sonnet");

    await page.getByRole("button", { name: `Delete ${name}`, exact: true }).click();
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Delete", exact: true })
      .click();
    await expect(profileRow(page, name)).toHaveCount(0);
    created = false;

    // A seed: edit its effort, see Edited, reset, see Default.
    await profileRow(page, "claude-smart").getByText("claude-smart", { exact: true }).click();
    await dialog.getByRole("combobox", { name: "Reasoning effort", exact: true }).click();
    await page.getByRole("option", { name: "Low", exact: true }).click();
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(dialog).not.toBeVisible();
    const smartRow = profileRow(page, "claude-smart");
    await expect(smartRow.getByText("Edited", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Delete claude-smart" })).toHaveCount(0);

    await page.getByRole("button", { name: "Reset claude-smart to default", exact: true }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Reset", exact: true }).click();
    await expect(smartRow.getByText("Default", { exact: true })).toBeVisible();
    expect((await api.get<Profile>("/api/model-profiles/claude-smart")).effort).toBeNull();

    await page.getByRole("tab", { name: "Groups", exact: true }).click();
    await expect(page.getByText("smart", { exact: true }).first()).toBeVisible();
    await clean.assertClean();
  } finally {
    if (created) await api.delete(`/api/model-profiles/${name}`);
    if (smart.seed?.defaults)
      await api.patch("/api/model-profiles/claude-smart", smart.seed.defaults);
  }
});

// Its own test: the expected 409 is a failed API response, which `clean` would flag.
test("model profiles: a profile a schedule holds shows the 409 reason on delete", async ({
  page,
  api,
}) => {
  const name = `claude-held-${Date.now()}`;
  const smart = await api.get<Profile>("/api/model-profiles/claude-smart");
  await api.post("/api/model-profiles", { name, harness: "claude", model: smart.model });
  const schedule = await api.post<{ id: string }>("/api/schedules", {
    name: `e2e-${name}`,
    intervalMs: 60 * 60 * 1000,
    taskTemplate: "e2e model profile hold",
    profile: name,
    enabled: false,
  });
  try {
    await page.goto("/settings/models");
    await page.getByRole("button", { name: `Delete ${name}`, exact: true }).click();
    const confirm = page.getByRole("alertdialog");
    await confirm.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(confirm.getByText(`"${name}" is in use`, { exact: false })).toBeVisible();
    await expect(confirm.getByText(schedule.id, { exact: false })).toBeVisible();
    await confirm.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(profileRow(page, name)).toHaveCount(1);
  } finally {
    await api.delete(`/api/schedules/${schedule.id}`);
    await api.delete(`/api/model-profiles/${name}`);
  }
});
