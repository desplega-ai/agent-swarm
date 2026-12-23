import { expect, test } from "../fixtures";

const NAME = "e2e-readable-title-tracker";
const TITLE = "Readable Title";

const definition = (title: string) => ({
  title,
  layout: "sidebar",
  models: {},
  defaultPage: "main",
  pages: {
    main: {
      root: "text",
      elements: { text: { type: "Text", props: { content: "Title check" } } },
    },
  },
});

test("an app with a title shows it in the list, the path and the app sidebar", async ({
  page,
  api,
  clean,
}) => {
  await expect(
    api.post("/api/apps", { name: NAME, definition: definition("a".repeat(81)) }),
  ).rejects.toThrow("400");

  const { app } = await api.post<{ app: { id: string } }>("/api/apps", {
    name: NAME,
    definition: definition(TITLE),
  });
  try {
    // The name is a slug. The words of the title find it, and the name stays the identifier.
    const { apps } = await api.get<{ apps: { name: string; title?: string }[] }>(
      "/api/apps?q=readable%20title",
    );
    expect(apps.map(({ name, title }) => ({ name, title }))).toEqual([
      { name: NAME, title: TITLE },
    ]);

    await page.goto("/apps?view=table");
    await page.getByRole("link", { name: TITLE, exact: true }).click();
    await expect(page.getByText("Title check")).toBeVisible();
    await expect(page.getByRole("navigation", { name: /breadcrumb/i })).toContainText(TITLE);
    await expect(page.getByTestId("app-runtime")).toContainText(TITLE);
    await expect(page.getByText(NAME)).toHaveCount(0);
    await clean.assertClean();
  } finally {
    await api.delete(`/api/apps/${app.id}`);
  }
});
