import { expect, test } from "../fixtures";

test.use({ video: "on" });

interface SessionFrame {
  loading: boolean;
  sidebar: string | null;
}

declare global {
  interface Window {
    setupSessionFrames: SessionFrame[];
  }
}

test("recovers from an unsuccessful first task in setup @local", async ({
  api,
  page,
  seed,
  swarm,
}, testInfo) => {
  test.skip(!seed, "local seeded API required");
  const worker = await api.post<{ id: string }>("/api/agents", {
    name: `e2e-first-task-${crypto.randomUUID()}`,
    harness_provider: "codex",
    isLead: false,
  });
  const original = await api.post<{ id: string }>("/api/tasks", {
    task: "Original onboarding task",
    agentId: worker.id,
    routingReason: "human_pinned",
  });
  await api.put("/api/onboarding", {
    action: "first_task",
    taskId: original.id,
    method: "free_form",
  });

  await page.goto("/setup?step=first_task");
  const sendAgain = page.getByRole("button", { name: "Send again", exact: true });
  const skip = page.getByRole("button", { name: "Skip", exact: true });
  await expect(page.getByRole("link", { name: "Open session" })).toBeVisible();
  await expect(sendAgain).toHaveCount(0);
  await expect(skip).toHaveCount(0);

  const headers = {
    Authorization: `Bearer ${swarm.apiKey}`,
    "X-Agent-ID": worker.id,
    "Content-Type": "application/json",
  };
  const claim = await fetch(`${swarm.apiUrl}/api/poll`, { headers });
  expect(claim.ok).toBe(true);
  const finish = await fetch(`${swarm.apiUrl}/api/tasks/${original.id}/finish`, {
    method: "POST",
    headers,
    body: JSON.stringify({ status: "failed", failureReason: "Synthetic onboarding failure" }),
  });
  expect(finish.ok).toBe(true);
  expect(await finish.json()).toMatchObject({ task: { status: "failed" } });
  await expect(page.getByText("FAILED", { exact: true })).toBeVisible({ timeout: 15_000 });
  await page.screenshot({ path: testInfo.outputPath("first-task-failed.png") });
  await expect(sendAgain).toBeVisible();
  await expect(skip).toBeEnabled();

  await sendAgain.click();
  const composer = page
    .getByRole("textbox", { name: "Describe a goal for the swarm" })
    .and(page.locator('[contenteditable="true"]'));
  const task = "Replacement onboarding task";
  await composer.fill(task);
  await page.getByRole("button", { name: "Send task", exact: true }).click();
  await expect(page).toHaveURL(/\/sessions\/[^/?]+/);
  const onboarding = await api.get<{
    state: { firstTaskId: string; steps: { first_task: { method: string } } };
  }>("/api/onboarding");
  const replacementId = onboarding.state.firstTaskId;
  expect(replacementId).not.toBe(original.id);
  expect(onboarding.state.steps.first_task.method).toBe("free_form");
  expect(await api.get(`/api/tasks/${replacementId}`)).toMatchObject({ task, source: "ui" });

  await api.post(`/api/tasks/${replacementId}/cancel`, {});
  await page.goto("/setup?step=first_task");
  await expect(page.getByText("CANCELLED", { exact: true })).toBeVisible();
  await expect(sendAgain).toBeVisible();
  await skip.click();
  await expect(page).toHaveURL(/\/$/);
  expect(await api.get("/api/onboarding")).toMatchObject({
    state: { steps: { first_task: { status: "skipped" } } },
  });
});

for (const width of [1280, 390]) {
  for (const colorScheme of ["light", "dark"] as const) {
    test.describe(`setup handoff ${width}px ${colorScheme}`, () => {
      test.use({
        viewport: { width, height: width === 390 ? 844 : 800 },
        colorScheme,
        reducedMotion: width === 390 && colorScheme === "dark" ? "reduce" : "no-preference",
      });
      test.describe.configure({ retries: 0 });

      test("first task paints the session without a loading frame @local", async ({
        page,
        seed,
        clean,
      }, testInfo) => {
        test.skip(!seed, "local seeded API required");
        // The worker API is reused, so give each browser a fresh first-task view.
        // Task creation and both setup actions still go to the real API.
        let sent = false;
        await page.route("**/api/onboarding", async (route) => {
          const request = route.request();
          if (request.method() === "GET" && !sent) {
            const response = await route.fetch({ maxRetries: 2 });
            const data = await response.json();
            data.state.firstTaskId = null;
            data.signals.firstTask = null;
            data.state.steps.first_task.status = "todo";
            await route.fulfill({ response, json: data });
          } else {
            if (request.method() === "PUT" && request.postDataJSON().action === "first_task") {
              sent = true;
            }
            await route.continue();
          }
        });

        // A cold CDN makes the lazy-route frame observable on every run.
        await page.route("**/assets/*.js", async (route) => {
          await new Promise((resolve) => setTimeout(resolve, 300));
          await route.continue();
        });
        await page.addInitScript(() => {
          window.setupSessionFrames = [];
          const sample = () => {
            const main = document.querySelector("#main-content");
            if (location.pathname.startsWith("/sessions/") && main) {
              window.setupSessionFrames.push({
                loading: Boolean(main.querySelector(".hive-loading-float")),
                sidebar:
                  document
                    .querySelector('[data-slot="sidebar"][data-state]')
                    ?.getAttribute("data-state") ?? null,
              });
            }
            requestAnimationFrame(sample);
          };
          requestAnimationFrame(sample);
        });

        await page.goto("/setup?step=first_task");
        if (colorScheme === "light") {
          await page.getByRole("button", { name: "Switch to light mode", exact: true }).click();
        }
        const task = "e2e first task session handoff";
        // The loading textarea shares this name; wait for the rich editor before filling it.
        const composer = page
          .getByRole("textbox", { name: "Describe a goal for the swarm" })
          .and(page.locator('[contenteditable="true"]'));
        await composer.fill(task);
        await page.getByRole("button", { name: "Send first task", exact: true }).click();
        await expect(page).toHaveURL(/\/sessions\/[^/?]+/);
        await page.screenshot({ path: testInfo.outputPath("handoff.png") });
        await expect(page.locator("#main-content")).toContainText(task);
        await expect
          .poll(() => page.evaluate(() => window.setupSessionFrames.length))
          .toBeGreaterThan(0);
        const frames = await page.evaluate(() => window.setupSessionFrames);
        await testInfo.attach("session-paint-frames", {
          body: JSON.stringify(frames, null, 2),
          contentType: "application/json",
        });
        await page.screenshot({ path: testInfo.outputPath("session.png") });
        expect(
          frames.filter((frame) => frame.loading),
          "painted route-loading frames",
        ).toEqual([]);
        if (width >= 768) {
          expect(
            frames.map((frame) => frame.sidebar),
            "sidebar is collapsed from the first paint",
          ).toEqual(frames.map(() => "collapsed"));
          // The route's temporary hold must restore the user's expanded nav.
          await page
            .locator('[data-slot="sidebar"]')
            .getByRole("link", { name: "Home", exact: true })
            .click();
          await expect(page.locator('[data-slot="sidebar"][data-state]')).toHaveAttribute(
            "data-state",
            "expanded",
          );
        }
        await clean.assertClean();
      });
    });
  }
}
