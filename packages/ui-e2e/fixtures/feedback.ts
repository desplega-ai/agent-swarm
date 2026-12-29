import type { Page } from "@playwright/test";

/** The value of `feedback_endpoint` in the specs. */
export const FEEDBACK = "https://feedback.e2e.test/v1/feedback";

/** Stub the feedback proxy (CORS included) and collect what the dashboard posts to it. */
export async function stubFeedback(page: Page): Promise<Array<Record<string, unknown>>> {
  const posts: Array<Record<string, unknown>> = [];
  const cors = {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "content-type",
  };
  await page.route(`${FEEDBACK}**`, async (route) => {
    const request = route.request();
    if (request.method() === "POST") posts.push(request.postDataJSON());
    await route.fulfill({ status: request.method() === "OPTIONS" ? 204 : 200, headers: cors });
  });
  return posts;
}

/** The feedback popup opens on the next load of a page. */
export async function openFeedbackPopup(page: Page, swarm: { apiUrl: string }) {
  // The fixture stores a fresh dismissal to keep the popup shut.
  await page.addInitScript(() => {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith("swarm:feedback-popup:")) localStorage.removeItem(key);
    }
  });
  // A completed workflow run is one of the popup's triggers.
  await page.route(`${swarm.apiUrl}/status`, async (route) => {
    const response = await route.fetch({ maxRetries: 2 });
    const body = await response.json();
    body.instance = { ...(body.instance ?? {}), workflow_runs_completed: 1 };
    await route.fulfill({ response, json: body });
  });
}
