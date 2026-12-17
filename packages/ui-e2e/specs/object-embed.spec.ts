import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";

/**
 * `ObjectEmbed` in an app. The object routes act on agent-fs, which this suite
 * does not run, so `/api/objects/:id/*` is stubbed in the browser with the
 * route contract (scripts/e2e/scenarios/objects-http.ts covers the server).
 * The stub recalculates the one formula (`B2 = A2*2`) the way the server would.
 */

const sheetId = "5f0c2a52-58c4-4c11-9e43-6f1f3c0f1a01";
const boardId = "5f0c2a52-58c4-4c11-9e43-6f1f3c0f1a02";

/**
 * Budget for an embed's first paint. A cold page load parses the app, fetches the
 * object and mounts the lazy view: the grid for a sheet, Excalidraw and its canvas
 * for a board. On a loaded CI runner that took 3.8 s to 5.5 s, past the 5 s expect
 * default, so every wait on that first paint uses this budget.
 */
const pageLoad = { timeout: 15_000 };

type Cell = { v?: number | string | boolean | null; f?: string };

const object = (id: string, kind: string, version: number) => ({
  id,
  kind,
  orgId: "org",
  driveId: "drive",
  path: `/objects/e2e.${kind}`,
  title: `e2e ${kind}`,
  fileVersion: version,
  ownerAgentId: null,
  createdAt: "2026-11-12T00:00:00.000Z",
  updatedAt: "2026-11-12T00:00:00.000Z",
  link: null,
});

/** An in-memory sheet behind GET and POST sheet-ops; survives page reloads. */
async function stubSheet(page: Page) {
  let version = 1;
  const cells: Record<string, Cell> = {
    A1: { v: "qty" },
    B1: { v: "double" },
    A2: { v: 2 },
    B2: { v: 4, f: "=A2*2" },
  };
  const ops: unknown[] = [];
  await page.route(`**/api/objects/${sheetId}**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === "POST" && url.pathname.endsWith("/sheet-ops")) {
      const op = request.postDataJSON() as { range: string; values: Cell["v"][][] };
      ops.push(op);
      const ref = op.range.split("!").pop() ?? "";
      cells[ref] = { v: op.values[0]?.[0] ?? null };
      cells.B2 = { v: Number(cells.A2?.v ?? 0) * 2, f: "=A2*2" };
      version += 1;
      await route.fulfill({
        json: { op: "setRange", range: op.range, version, changed: 1, recalculated: 1 },
      });
      return;
    }
    if (url.searchParams.get("knownVersion") === String(version)) {
      await route.fulfill({
        json: { object: object(sheetId, "sheet", version), version, unchanged: true },
      });
      return;
    }
    await route.fulfill({
      json: {
        object: object(sheetId, "sheet", version),
        version,
        unchanged: false,
        content: {
          format: "swarm-sheet/1",
          swarm: { id: sheetId, kind: "sheet" },
          tabs: [{ name: "Sheet1", cells }],
        },
      },
    });
  });
  return ops;
}

async function createApp(
  api: { post: <T>(path: string, body: unknown) => Promise<T> },
  name: string,
  objectId: string,
) {
  const { app } = await api.post<{ app: { id: string } }>("/api/apps", {
    name,
    definition: {
      models: {},
      queries: {},
      pages: {
        main: {
          root: "embed",
          elements: { embed: { type: "ObjectEmbed", props: { objectId, height: 420 } } },
        },
      },
      defaultPage: "main",
    },
  });
  return app.id;
}

test("ObjectEmbed sheet: an edited cell saves, recalculates and survives a reload", {
  tag: "@objects",
}, async ({ page, api, seed, clean }) => {
  test.skip(!seed, "remote run without seed");
  const ops = await stubSheet(page);
  const appId = await createApp(api, "e2e-object-embed-sheet", sheetId);
  try {
    await page.goto(`/apps/${appId}`);
    const grid = page.locator('[data-object-kind="sheet"]');
    const a2 = grid.locator('.ag-row[row-id="2"] [col-id="A"]');
    const b2 = grid.locator('.ag-row[row-id="2"] [col-id="B"]');
    await expect(b2).toHaveText("4", pageLoad);

    await a2.dblclick();
    const editor = grid.locator(".ag-cell-editor input");
    await expect(editor).toHaveValue("2");
    await editor.fill("21");
    await editor.press("Enter");
    await expect(b2).toHaveText("42");
    expect(ops).toEqual([{ op: "setRange", range: "'Sheet1'!A2", values: [[21]] }]);

    // A formula cell edits as its formula.
    await b2.dblclick();
    await expect(editor).toHaveValue("=A2*2");
    await editor.press("Escape");

    await page.reload();
    await expect(a2).toHaveText("21", pageLoad);
    await expect(b2).toHaveText("42");
    await clean.assertClean();
  } finally {
    await api.delete(`/api/apps/${appId}`);
  }
});

type BoardSave = { content: { elements: unknown[]; swarm: unknown }; ifMatch: number };

/** A board at version 1 behind GET; each PUT takes the next canned answer. */
async function stubBoard(page: Page, answers: Array<{ status: number; version: number }>) {
  const saves: BoardSave[] = [];
  await page.route(`**/api/objects/${boardId}**`, async (route) => {
    const request = route.request();
    if (request.method() === "PUT") {
      saves.push(request.postDataJSON());
      const { status, version } = answers.shift() ?? { status: 200, version: 99 };
      await route.fulfill(
        status === 409
          ? { status, json: { error: "the board changed on agent-fs", version } }
          : { json: { object: object(boardId, "board", version), version } },
      );
      return;
    }
    await route.fulfill({
      json: {
        object: object(boardId, "board", 1),
        version: 1,
        unchanged: new URL(request.url()).searchParams.has("knownVersion"),
        content: {
          type: "excalidraw",
          version: 2,
          elements: [],
          appState: { viewBackgroundColor: "#ffffff" },
          files: {},
          swarm: { id: boardId, kind: "board" },
        },
      },
    });
  });
  return saves;
}

async function drawRectangle(page: Page) {
  const canvas = page.locator('[data-object-kind="board"] canvas.interactive');
  await expect(canvas).toBeVisible(pageLoad);
  const box = await canvas.boundingBox();
  if (!box) throw new Error("board canvas has no box");
  await canvas.click({ position: { x: 20, y: 20 } });
  await page.keyboard.press("r");
  await page.mouse.move(box.x + box.width / 3, box.y + box.height / 3);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 5 });
  await page.mouse.up();
}

test("ObjectEmbed board: a drawn rectangle autosaves the scene with ifMatch", {
  tag: "@objects",
}, async ({ page, api, seed }) => {
  test.skip(!seed, "remote run without seed");
  const saves = await stubBoard(page, [{ status: 200, version: 2 }]);
  const appId = await createApp(api, "e2e-object-embed-board", boardId);
  try {
    await page.goto(`/apps/${appId}`);
    await drawRectangle(page);
    await expect.poll(() => saves.length, { timeout: 10_000 }).toBe(1);
    expect(saves[0]?.ifMatch).toBe(1);
    expect(saves[0]?.content.elements).toHaveLength(1);
    expect(saves[0]?.content.swarm).toEqual({ id: boardId, kind: "board" });
  } finally {
    await api.delete(`/api/apps/${appId}`);
  }
});

test("ObjectEmbed board: a save 409 offers Keep mine, which saves over the newer version", {
  tag: "@objects",
}, async ({ page, api, seed }) => {
  test.skip(!seed, "remote run without seed");
  const saves = await stubBoard(page, [
    { status: 409, version: 2 },
    { status: 200, version: 3 },
  ]);
  const appId = await createApp(api, "e2e-object-embed-conflict", boardId);
  try {
    await page.goto(`/apps/${appId}`);
    await drawRectangle(page);
    const banner = page.getByRole("alert").filter({ hasText: "Someone else changed this board." });
    await expect(banner).toBeVisible({ timeout: 10_000 });
    await banner.getByRole("button", { name: "Keep mine" }).click();
    await expect(banner).toBeHidden();
    expect(saves.map((save) => save.ifMatch)).toEqual([1, 2]);
    expect(saves[1]?.content.elements).toHaveLength(1);
  } finally {
    await api.delete(`/api/apps/${appId}`);
  }
});

test("ObjectEmbed fill: a board in a fill Tabs panel takes the rest of the viewport", {
  tag: "@objects",
}, async ({ page, api, seed }) => {
  test.skip(!seed, "remote run without seed");
  await stubBoard(page, []);
  const { app } = await api.post<{ app: { id: string } }>("/api/apps", {
    name: "e2e-object-embed-fill",
    definition: {
      models: {},
      queries: {},
      pages: {
        main: {
          root: "tabs",
          elements: {
            tabs: {
              type: "Tabs",
              props: {
                id: "t",
                fill: true,
                tabs: [
                  { key: "intro", label: "Intro" },
                  { key: "board", label: "Board" },
                ],
              },
              children: ["intro", "embed"],
            },
            intro: { type: "Text", props: { content: "intro" } },
            embed: { type: "ObjectEmbed", props: { objectId: boardId, height: 200, fill: true } },
          },
        },
      },
      defaultPage: "main",
    },
  });
  try {
    await page.goto(`/apps/${app.id}`);
    await page.getByRole("tab", { name: "Board" }).click();
    const embed = page.locator('[data-object-kind="board"]');
    await expect(embed.locator("canvas.interactive")).toBeVisible(pageLoad);
    const box = await embed.boundingBox();
    const viewport = page.viewportSize();
    if (!box || !viewport) throw new Error("no embed box or viewport");
    // Grew past its 200 px minimum and ends inside the viewport: the page does not scroll.
    expect(box.height).toBeGreaterThan(300);
    expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
  } finally {
    await api.delete(`/api/apps/${app.id}`);
  }
});

for (const variant of ["tabs", "segmented"] as const) {
  test(`ObjectEmbed fill: a board taller than its ${variant} fill panel scrolls inside it, not over the button below`, {
    tag: "@objects",
  }, async ({ page, api, seed }) => {
    test.skip(!seed, "remote run without seed");
    // 400 px tall: the board's 480 px minimum cannot fit the panel.
    await page.setViewportSize({ width: 1280, height: 400 });
    await stubBoard(page, []);
    const { app } = await api.post<{ app: { id: string } }>("/api/apps", {
      name: `e2e-object-embed-fill-overflow-${variant}`,
      definition: {
        models: {},
        queries: {},
        pages: {
          main: {
            root: "column",
            elements: {
              column: {
                type: "Stack",
                props: { direction: "column", fill: true, motion: "none" },
                children: ["tabs", "after"],
              },
              tabs: {
                type: "Tabs",
                props: {
                  id: "t",
                  fill: true,
                  ...(variant === "segmented" ? { variant: "segmented" } : {}),
                  tabs: [
                    { key: "intro", label: "Intro" },
                    { key: "board", label: "Board" },
                  ],
                },
                children: ["intro", "embed"],
              },
              intro: { type: "Text", props: { content: "intro" } },
              embed: { type: "ObjectEmbed", props: { objectId: boardId, fill: true } },
              after: { type: "Button", props: { label: "After the tabs" } },
            },
          },
        },
        defaultPage: "main",
      },
    });
    try {
      await page.goto(`/apps/${app.id}`);
      const embed = page.locator('[data-object-kind="board"]');
      // The board mounts in the hidden panel first; open it once its canvas exists.
      await expect(embed.locator("canvas.interactive")).toBeAttached(pageLoad);
      await page.getByRole(variant === "tabs" ? "tab" : "radio", { name: "Board" }).click();
      await expect(embed.locator("canvas.interactive")).toBeVisible(pageLoad);

      // The button below the Tabs takes the click: the board does not paint over it.
      await page
        .getByRole("button", { name: "After the tabs" })
        .click({ trial: true, timeout: 5_000 });

      const box = await embed.boundingBox();
      if (!box) throw new Error("no embed box");
      // The embed keeps its 480 px minimum; the panel scrolls instead of the page.
      expect(box.height).toBeGreaterThanOrEqual(479);
      const pageScrolls = await page.evaluate(() => {
        const root = document.scrollingElement ?? document.documentElement;
        return root.scrollHeight > root.clientHeight;
      });
      expect(pageScrolls).toBe(false);
    } finally {
      await api.delete(`/api/apps/${app.id}`);
    }
  });
}
