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

// Remote-safe: it touches only a profile it creates. The tests that edit or reset a tier
// seed are `@local` (the config drops them in remote mode): a reset there would erase the
// target's own seed edits.
test("model profiles: create, edit and delete a profile", async ({ page, api, clean }) => {
  const name = `claude-test-${Date.now()}`;
  let created = false;
  try {
    await page.goto("/settings/models");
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

    await page.getByRole("tab", { name: "Groups", exact: true }).click();
    await expect(page.getByText("smart", { exact: true }).first()).toBeVisible();
    await clean.assertClean();
  } finally {
    if (created) await api.delete(`/api/model-profiles/${name}`);
  }
});

test("model profiles: edit and reset a seed", { tag: "@local" }, async ({ page, api, clean }) => {
  const smart = await api.get<Profile>("/api/model-profiles/claude-smart");
  expect(smart.seed?.state).toBe("default");
  try {
    await page.goto("/settings/models");
    const dialog = page.getByRole("dialog");
    // Edit its effort, see Edited, reset, see Default.
    await expect(
      profileRow(page, "claude-smart").getByText("Default", { exact: true }),
    ).toBeVisible();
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
    await clean.assertClean();
  } finally {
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

const READ_ONLY_NOTICE = "Read only: writing model profiles needs the operator API key.";

// Its own test: the mocked 403s are failed responses, which `clean` would flag.
// `@local`: it edits and resets the claude-regular seed.
test("model profiles: a 403 closes the open write dialog and turns the page read only", {
  tag: "@local",
}, async ({ page, api }) => {
  const name = `claude-locked-${Date.now()}`;
  const seed = await api.get<Profile>("/api/model-profiles/claude-regular");
  await api.post("/api/model-profiles", { name, harness: "claude", model: seed.model });
  // An edited seed, so its Reset action shows. Each test edits its own seed:
  // the tests of this file run in parallel.
  await api.patch("/api/model-profiles/claude-regular", { effort: "low" });
  await page.route("**/api/model-profiles/*", (route) =>
    ["PATCH", "DELETE"].includes(route.request().method())
      ? route.fulfill({
          status: 403,
          contentType: "application/json",
          body: JSON.stringify({ error: "Forbidden: operator key required" }),
        })
      : route.fallback(),
  );
  const expectLocked = async () => {
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await expect(page.getByText(READ_ONLY_NOTICE, { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "New profile", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: `Delete ${name}`, exact: true })).toHaveCount(0);
  };
  try {
    // The edit dialog.
    await page.goto("/settings/models");
    await profileRow(page, name).getByText(name, { exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("combobox", { name: "Reasoning effort", exact: true }).click();
    await page.getByRole("option", { name: "High", exact: true }).click();
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expectLocked();

    // The delete confirmation.
    await page.reload();
    await page.getByRole("button", { name: `Delete ${name}`, exact: true }).click();
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Delete", exact: true })
      .click();
    await expectLocked();

    // The reset confirmation.
    await page.reload();
    await page
      .getByRole("button", { name: "Reset claude-regular to default", exact: true })
      .click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Reset", exact: true }).click();
    await expectLocked();
    await expect(
      page.getByRole("button", { name: "Reset claude-regular to default", exact: true }),
    ).toHaveCount(0);
  } finally {
    await page.unroute("**/api/model-profiles/*");
    await api.delete(`/api/model-profiles/${name}`);
    if (seed.seed?.defaults)
      await api.patch("/api/model-profiles/claude-regular", seed.seed.defaults);
  }
});

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  // `@local`: it edits and resets the claude-ultra seed.
  test("model profiles: delete a custom profile and reset an edited seed at 390px", {
    tag: "@local",
  }, async ({ page, api, clean }) => {
    const name = `claude-phone-${Date.now()}`;
    const seed = await api.get<Profile>("/api/model-profiles/claude-ultra");
    await api.post("/api/model-profiles", { name, harness: "claude", model: seed.model });
    await api.patch("/api/model-profiles/claude-ultra", { effort: "low" });
    let created = true;
    try {
      await page.goto("/settings/models");
      // A tier seed is never deletable, on a phone row either.
      await expect(
        page.getByRole("button", { name: "Reset claude-ultra to default", exact: true }),
      ).toBeVisible();
      await expect(page.getByRole("button", { name: "Delete claude-ultra" })).toHaveCount(0);

      await page.getByRole("button", { name: `Delete ${name}`, exact: true }).click();
      await page
        .getByRole("alertdialog")
        .getByRole("button", { name: "Delete", exact: true })
        .click();
      await expect(page.getByRole("button", { name: `Delete ${name}`, exact: true })).toHaveCount(
        0,
      );
      created = false;

      await page
        .getByRole("button", { name: "Reset claude-ultra to default", exact: true })
        .click();
      await page
        .getByRole("alertdialog")
        .getByRole("button", { name: "Reset", exact: true })
        .click();
      await expect(
        page.getByRole("button", { name: "Reset claude-ultra to default", exact: true }),
      ).toHaveCount(0);
      await expect
        .poll(async () => (await api.get<Profile>("/api/model-profiles/claude-ultra")).effort)
        .toBeNull();
      await clean.assertClean();
    } finally {
      if (created) await api.delete(`/api/model-profiles/${name}`);
      if (seed.seed?.defaults)
        await api.patch("/api/model-profiles/claude-ultra", seed.seed.defaults);
    }
  });
});
