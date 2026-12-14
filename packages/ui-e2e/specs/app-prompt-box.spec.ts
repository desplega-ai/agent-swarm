import { expect, test } from "../fixtures";

// Chromium-only behavior happy-dom cannot reproduce: native number validation
// (`e` is bad input) and the textarea's rendered height under `maxRows`.
test("app Form prompt box: Enter honors native validation and maxRows 1 caps the height", async ({
  page,
  api,
  seed,
  clean,
}) => {
  test.skip(!seed, "remote run without seed");
  const { app } = await api.post<{ app: { id: string } }>("/api/apps", {
    name: "e2e-prompt-box",
    definition: {
      models: {},
      queries: {},
      defaultPage: "main",
      pages: {
        main: {
          root: "body",
          elements: {
            body: { type: "Stack", props: { maxWidth: 720 }, children: ["prompt", "one"] },
            prompt: {
              type: "Form",
              props: {
                id: "prompt",
                submitLabel: "Send",
                submitAlign: "inline",
                submitOnEnter: true,
                fields: [
                  { name: "budget", label: "Budget", kind: "number" },
                  { name: "idea", label: "Idea", kind: "text", rows: 2, maxRows: 6 },
                ],
                onSubmit: [{ action: "ui.toast", params: { message: { $form: "idea" } } }],
              },
            },
            one: {
              type: "Form",
              props: {
                id: "one",
                fields: [{ name: "line", label: "Line", kind: "text", maxRows: 1 }],
                onSubmit: [],
              },
            },
          },
        },
      },
    },
  });
  try {
    await page.goto(`/apps/${app.id}`);
    const budget = page.getByLabel("Budget", { exact: true });
    const idea = page.getByLabel("Idea", { exact: true });
    // The toast echoes the submitted text, so each submit is told apart. A
    // toast can be gone by the end, so record every one that ever renders.
    const toasts = page.locator("[data-sonner-toast]");
    await page.evaluate(() => {
      const seen: string[] = [];
      Object.assign(window, { seenToasts: seen });
      new MutationObserver(() => {
        for (const el of Array.from(document.querySelectorAll("[data-sonner-toast]"))) {
          const text = el.textContent ?? "";
          if (!seen.includes(text)) seen.push(text);
        }
      }).observe(document.body, { childList: true, subtree: true, characterData: true });
    });
    await budget.pressSequentially("e");
    expect(await budget.evaluate((el: HTMLInputElement) => el.validity.badInput)).toBe(true);
    await idea.fill("Blocked draft");
    await idea.press("Enter");
    await page.getByRole("button", { name: "Send" }).click();
    await budget.press("Backspace");
    await idea.fill("Ship it");
    await idea.press("Enter");
    // Submits run in order: once the valid one shows, a leaked blocked one already would.
    await expect(toasts.filter({ hasText: "Ship it" })).toHaveCount(1);
    const seen = await page.evaluate(
      () => (window as unknown as { seenToasts: string[] }).seenToasts,
    );
    expect(seen.join("|")).toContain("Ship it");
    expect(seen.join("|")).not.toContain("Blocked draft");

    // The Textarea's own min-height must not beat a one-line cap.
    const line = page.getByLabel("Line", { exact: true });
    const { height, maxHeight } = await line.evaluate((el) => ({
      height: el.getBoundingClientRect().height,
      maxHeight: Number.parseFloat(getComputedStyle(el).maxHeight),
    }));
    expect(maxHeight).toBeLessThan(64);
    expect(height).toBeCloseTo(maxHeight, 0);
    await clean.assertClean();
  } finally {
    await api.delete(`/api/apps/${app.id}`);
  }
});
