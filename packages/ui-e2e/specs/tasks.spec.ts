import { expect, test } from "../fixtures";

const TASK_PROMPT = "e2e in-progress task";
const SEEDED_LOG_LINE = "Hello from the e2e seed";

// The task page shows two columns from 60rem of page width. The chromium
// project's Desktop Chrome device (1280x720) leaves 976 px once the sidebar
// takes its share, just over that. The wide tests pin a wide window, so they
// do not depend on that margin.
test.use({ viewport: { width: 1440, height: 900 } });

test("tasks list opens the seeded task and its session logs", async ({ page, seed, clean }) => {
  test.skip(!seed, "remote run without seed");
  await page.goto("/tasks");

  // Other specs can leave newer tasks above the seed in the virtualized grid.
  // Fill once: the box mirrors the URL `search` param, and a second fill can
  // append to the first value and filter the list to zero rows.
  const search = page.getByPlaceholder("Search by description or ID...");
  await search.fill(TASK_PROMPT);
  await expect(search).toHaveValue(TASK_PROMPT);
  const row = page.getByRole("row", { name: new RegExp(TASK_PROMPT) });
  await expect(row).toBeVisible();
  await expect(row.getByText("IN PROGRESS")).toBeVisible();

  await row.getByText(TASK_PROMPT).click();
  await expect(page).toHaveURL(`/tasks/${seed!.tasks.inProgress}`);

  // The transcript repeats the prompt, so match the heading role: plain text
  // matches two elements once both have rendered (a strict-mode violation).
  await expect(page.getByRole("heading", { level: 1, name: TASK_PROMPT })).toBeVisible();
  // The detail page renders both the narrow tab layout and the wide two-column
  // layout (switched by the page's own width), so text assertions filter to the
  // visible copy. At 1440px the center column shows the transcript inline; the
  // "Transcript" tab only shows in the narrow layout.
  await expect(page.getByText(SEEDED_LOG_LINE).filter({ visible: true })).toBeVisible();

  await clean.assertClean();
});

test("fenced code uses the message column on Sessions and Tasks", async ({ page, api, seed }) => {
  test.skip(!seed, "remote run without seed");
  const { id } = await api.post<{ id: string }>("/api/tasks", {
    task: [
      "add",
      "```",
      "<script async src='https://example.org/analytics.js'></script>",
      "```",
      "please",
    ].join("\n"),
    source: "ui",
    requestedByUserId: seed!.user.id,
  });
  for (const [route, label] of [
    ["sessions", "Your message"],
    ["tasks", "Task prompt"],
  ]) {
    await page.goto(`/${route}/${id}`);
    const row = page.getByRole("region", { name: label, exact: true }).filter({ visible: true });
    const snippet = row.locator("[data-monaco-snippet]");
    await expect(snippet).toBeVisible();
    // Allow room for the avatar and padding, but catch a block sized only by "please".
    const rowWidth = (await row.boundingBox())!.width;
    const snippetWidth = (await snippet.boundingBox())!.width;
    expect(snippetWidth).toBeGreaterThan(rowWidth - 100);
    expect(snippetWidth).toBeLessThanOrEqual(rowWidth);
  }
});

test("task metadata: a known key in the summary, the rest under Technical details", async ({
  page,
  api,
  seed,
  clean,
}) => {
  test.skip(!seed, "remote run without seed");
  const { id } = await api.post<{ id: string }>("/api/tasks", {
    task: "e2e task with metadata",
    source: "ui",
    requestedByUserId: seed!.user.id,
    metadata: { nativeAgent: "reviewer", ticket: "DES-1234", routing: { team: "infra" } },
  });
  // A session that started on a harness without native agents: the request was not applied.
  await api.put(`/api/tasks/${id}/session`, {
    claudeSessionId: crypto.randomUUID(),
    provider: "claude",
    providerMeta: { transport: "cli" },
  });
  await page.goto(`/tasks/${id}`);

  // The page renders the rail in both layouts; only the wide one shows here.
  const value = (label: string) =>
    page
      .locator("dt", { hasText: new RegExp(`^${label}$`) })
      .filter({ visible: true })
      .locator("xpath=following-sibling::dd");
  await expect(value("Native agent")).toContainText("reviewer");
  await expect(value("Native agent")).toContainText("Not applied");

  await page
    .getByRole("button", { name: "Technical details", exact: true })
    .filter({ visible: true })
    .click();
  await expect(
    page
      .getByRole("heading", { level: 3, name: "Metadata", exact: true })
      .filter({ visible: true }),
  ).toBeVisible();
  await expect(value("ticket")).toHaveText("DES-1234");
  await expect(value("routing")).toContainText('"team": "infra"');
  // A known key has its own row: it is not in the generic list too.
  await expect(value("nativeAgent")).toHaveCount(0);

  await clean.assertClean();
});

test.describe("below the 60rem page-width switch (tabs layout)", () => {
  test.use({ viewport: { width: 900, height: 900 } });

  test("the transcript opens from the Transcript tab", async ({ page, seed, clean }) => {
    test.skip(!seed, "remote run without seed");
    await page.goto(`/tasks/${seed!.tasks.inProgress}`);

    await expect(page.getByRole("heading", { level: 1, name: TASK_PROMPT })).toBeVisible();
    // Every task opens on Transcript.
    await expect(page.getByRole("tab", { name: "Transcript", exact: true })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(page.getByText(SEEDED_LOG_LINE).filter({ visible: true })).toBeVisible();

    await clean.assertClean();
  });
});

// The transcript is the first tab for every status, at a narrow window and at
// a desktop window whose expanded sidebar (16rem) leaves the page under 60rem.
for (const width of [900, 1200]) {
  test.describe(`a ${width}px window opens every task on its transcript`, () => {
    test.use({ viewport: { width, height: 900 } });

    for (const status of ["completed", "pendingLead"] as const) {
      test(`${status} task`, async ({ page, seed, clean }) => {
        test.skip(!seed, "remote run without seed");
        await page.goto(`/tasks/${seed!.tasks[status]}`);

        const tab = page.getByRole("tab", { name: "Transcript", exact: true });
        await expect(tab).toBeVisible();
        await expect(tab).toHaveAttribute("aria-selected", "true");
        await expect(page.getByRole("tab", { name: "Details", exact: true })).toHaveAttribute(
          "aria-selected",
          "false",
        );

        await clean.assertClean();
      });
    }
  });
}

test("Claude SDK enables Interrupt and sends steer through the real API @local", async ({
  page,
  seed,
  api,
  clean,
}) => {
  test.skip(!seed, "remote run without seed");
  const taskId = seed!.tasks.inProgress;
  const task = await api.get<{
    claudeSessionId?: string;
    provider?: string;
    providerMeta?: Record<string, unknown>;
  }>(`/api/tasks/${taskId}`);
  const sessionId = task.claudeSessionId ?? crypto.randomUUID();
  try {
    await api.put("/api/config", {
      scope: "global",
      key: "STEERING_ENABLED",
      value: "true",
      isSecret: false,
    });
    await api.post("/api/config/reload", {});
    await api.put(`/api/tasks/${taskId}/session`, {
      claudeSessionId: sessionId,
      provider: "claude",
      providerMeta: { transport: "cli" },
    });
    await page.goto(`/tasks/${taskId}`);
    const interrupt = page
      .getByRole("radio", { name: "Interrupt", exact: true })
      .filter({ visible: true });
    await expect(interrupt).toHaveAttribute("aria-disabled", "true");
    await api.put(`/api/tasks/${taskId}/session`, {
      claudeSessionId: sessionId,
      provider: "claude",
      providerMeta: { transport: "sdk" },
    });
    // The dashboard persists its React Query cache in localStorage
    // (`apps/ui/src/app/providers.tsx`), and a restored record younger than the
    // 2 s `staleTime` counts as fresh: a reload landing inside that window skips
    // the mount refetch and holds the pre-write transport until the
    // `["task", id]` query's default 10 s `refetchInterval`. Whether the reload
    // lands there is a few hundred ms of boot timing, which is why the same
    // shard is green in one merge group and red in the next (run 44341267991).
    // Wait for a task GET (mount refetch or poll), and keep a full interval of
    // slack on the assertion: a poll issued before the transport PUT can still
    // answer with the pre-write record, and the next read is 10 s away. 25 s
    // stays well inside the 60 s test timeout.
    const refetched = page.waitForResponse(
      (r) => r.url().endsWith(`/api/tasks/${taskId}`) && r.request().method() === "GET",
    );
    await page.reload();
    await refetched;
    await expect(interrupt).not.toHaveAttribute("aria-disabled", "true", { timeout: 25_000 });
    await interrupt.click();
    const message = `SDK redirect ${crypto.randomUUID()}`;
    await page
      .getByRole("textbox", { name: "Steer the task…", exact: true })
      .filter({ visible: true })
      .fill(message);
    const response = page.waitForResponse(
      (r) => r.url().endsWith(`/api/tasks/${taskId}/steer`) && r.request().method() === "POST",
    );
    await page
      .getByRole("button", { name: "Steer", exact: true })
      .filter({ visible: true })
      .click();
    const sent = await response;
    expect(sent.ok()).toBeTruthy();
    expect(await sent.json()).toMatchObject({ outcome: "steered", effectiveMode: "steer" });
    const history = await api.get<{
      messages: Array<{ body: string; mode: string; status: string }>;
    }>(`/api/tasks/${taskId}/steering-messages`);
    expect(history.messages).toContainEqual(
      expect.objectContaining({ body: message, mode: "steer", status: "pending" }),
    );
    await clean.assertClean();
  } finally {
    await api.put(`/api/tasks/${taskId}/session`, {
      claudeSessionId: sessionId,
      provider: task.provider ?? "claude",
      providerMeta: task.providerMeta ?? {},
    });
    await api.put("/api/config", {
      scope: "global",
      key: "STEERING_ENABLED",
      value: "false",
      isSecret: false,
    });
    await api.post("/api/config/reload", {});
  }
});

test("a screenshot rides on a steer to the running task @local", async ({
  page,
  seed,
  api,
  clean,
}) => {
  test.skip(!seed, "remote run without seed");
  const taskId = seed!.tasks.inProgress;
  try {
    await api.put("/api/config", {
      scope: "global",
      key: "STEERING_ENABLED",
      value: "true",
      isSecret: false,
    });
    await api.post("/api/config/reload", {});
    await page.goto(`/tasks/${taskId}`);
    // The lazy editor replaces a textarea; filling that fallback mid-swap loses the draft.
    const box = page
      .getByRole("textbox", { name: "Steer the task…", exact: true })
      .and(page.locator('[contenteditable="true"]'))
      .filter({ visible: true });
    const message = `see the screenshot ${crypto.randomUUID()}`;
    await box.fill(message);
    const name = `steer-shot-${crypto.randomUUID().slice(0, 8)}.png`;
    await page
      .locator("form")
      .filter({ has: box })
      .locator('input[type="file"]')
      .setInputFiles({ name, mimeType: "image/png", buffer: Buffer.from([137, 80, 78, 71]) });
    // The file stays on the steer box: no switch to a follow-up.
    const steer = page
      .getByRole("button", { name: "Steer", exact: true })
      .filter({ visible: true });
    await expect(steer).toBeVisible();
    await expect(page.getByRole("button", { name: `Remove ${name}`, exact: true })).toBeVisible();
    if (process.env.UI_E2E_SCREENSHOT_DIR) {
      await page.screenshot({ path: `${process.env.UI_E2E_SCREENSHOT_DIR}/steer-with-file.png` });
    }
    const response = page.waitForResponse(
      (r) => r.url().endsWith(`/api/tasks/${taskId}/steer`) && r.request().method() === "POST",
    );
    await steer.click();
    const sent = await response;
    expect(sent.ok()).toBeTruthy();
    expect(sent.request().postDataJSON().attachmentIds).toHaveLength(1);
    const history = await api.get<{
      messages: Array<{ body: string; attachments?: Array<{ name: string }> }>;
    }>(`/api/tasks/${taskId}/steering-messages`);
    expect(history.messages).toContainEqual(
      expect.objectContaining({ body: message, attachments: [expect.objectContaining({ name })] }),
    );
    // Sent: the box is empty again.
    await expect(page.getByRole("button", { name: `Remove ${name}`, exact: true })).toHaveCount(0);
    await clean.assertClean();
  } finally {
    await api.put("/api/config", {
      scope: "global",
      key: "STEERING_ENABLED",
      value: "false",
      isSecret: false,
    });
    await api.post("/api/config/reload", {});
  }
});
