import type { BrowserContext, BrowserContextOptions, Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { deleteUser } from "../fixtures/delete-user";

const PREFIX = "e2e-connections-";
/** whoami answers after the switch, and the guard waits for it. */
const POLL_TIMEOUT = 15_000;
const CONNECTIONS_KEY = "agent-swarm-connections";

interface Minted {
  plaintext: string;
}

function sidebar(page: Page) {
  return page.locator('[data-slot="sidebar"]').first();
}

/** The product pages of a sidebar: the nav groups and the footer, without the brand row. */
function productLinks(nav: Locator) {
  return nav.locator('[data-sidebar="content"], [data-sidebar="footer"]').getByRole("link");
}

/** Opens every collapsed sidebar group (Build starts collapsed), so its links render. */
async function expandGroups(nav: Locator) {
  // The icon rail hides the group buttons, and a click on one would wait forever.
  await expect(nav).toHaveAttribute("data-state", "expanded");
  const collapsed = nav.locator('[data-sidebar="content"] button[aria-expanded="false"]');
  for (let i = 0; i < 10 && (await collapsed.count()) > 0; i++) await collapsed.first().click();
}

/** Picks `name` in the sidebar's connection switcher, without a reload. */
async function switchTo(page: Page, from: string, name: string) {
  // Sessions keeps the sidebar to its icon rail, which hides the switcher.
  // Poll instead of `if (isVisible()) click()` so a sidebar that expands
  // between the check and the click does not stall on the now-hidden button.
  const switcher = sidebar(page).getByRole("button", { name: from, exact: true });
  const expand = page.getByRole("button", { name: "Expand sidebar" });
  await expect
    .poll(async () => {
      if (await switcher.isVisible()) return true;
      if (await expand.isVisible()) await expand.click({ timeout: 1_000 }).catch(() => {});
      return switcher.isVisible();
    })
    .toBe(true);
  await switcher.click();
  await page.getByRole("menuitem", { name }).click();
}

test.describe("connection switch @local", () => {
  // The test records what it makes here, so the cleanup also runs after a timeout.
  let people: string[] = [];
  let context: BrowserContext | undefined;

  test.afterEach(async ({ api, request, seed, swarm }) => {
    // Capture before the reset below: the steps run after it.
    const opened = context;
    const steps = [
      async () => opened?.close(),
      ...people.map((id) => async () => {
        // A holder blocks the role delete.
        await api.put(`/api/users/${id}/roles`, { roles: ["viewer"] });
        await deleteUser(request, swarm, seed?.agents.lead ?? "", id);
      }),
      async () => {
        const { roles } = await api.get<{ roles: { id: string; name: string }[] }>(
          "/api/rbac/roles",
        );
        for (const role of roles) {
          if (role.name.startsWith(PREFIX)) await api.delete(`/api/rbac/roles/${role.id}`);
        }
      },
    ];
    context = undefined;
    people = [];
    // Every step runs. The test's own error stays first, and a cleanup error is added after it.
    const errors: unknown[] = [];
    for (const step of steps) await step().catch((error: unknown) => errors.push(error));
    if (errors.length > 0) throw errors[0];
  });

  test("user A, then the operator key, then user B: each connection gets its own pages", async ({
    api,
    browser,
    seed,
    storageState,
    swarm,
  }) => {
    test.skip(!seed, "needs the seeded lead to delete the test users");
    // A: Sessions only. B: Requester, which has no Automations.
    const sessionsOnly = `${PREFIX}sessions-only`;
    await api.post("/api/rbac/roles", {
      name: sessionsOnly,
      areas: { "sessions-tasks": "manage" },
      sections: ["sessions"],
    });
    const keys: string[] = [];
    for (const [name, role] of [
      ["Connection A", sessionsOnly],
      ["Connection B", "requester"],
    ]) {
      const { user } = await api.post<{ user: { id: string } }>("/api/users", {
        name,
        email: `${PREFIX}${Date.now()}-${people.length}@example.com`,
      });
      people.push(user.id);
      await api.put(`/api/users/${user.id}/roles`, { roles: [role] });
      const minted = await api.post<Minted>(`/api/users/${user.id}/mcp-tokens`, {
        label: "ui-e2e-connections",
      });
      keys.push(minted.plaintext);
    }
    const connections = {
      connections: [
        { id: "conn_a", name: "e2e user A", apiUrl: swarm.apiUrl, apiKey: keys[0] },
        { id: "conn_op", name: "e2e operator", apiUrl: swarm.apiUrl, apiKey: swarm.apiKey },
        { id: "conn_b", name: "e2e user B", apiUrl: swarm.apiUrl, apiKey: keys[1] },
      ],
      activeId: "conn_a",
    };
    const state = storageState as Exclude<BrowserContextOptions["storageState"], string>;
    context = await browser.newContext({
      storageState: {
        cookies: [],
        origins: (state?.origins ?? []).map(({ origin, localStorage }) => ({
          origin,
          localStorage: localStorage.map((entry) =>
            entry.name === CONNECTIONS_KEY
              ? { name: entry.name, value: JSON.stringify(connections) }
              : entry,
          ),
        })),
      },
    });
    const page = await context.newPage();
    const nav = sidebar(page);
    const palette = page.getByRole("dialog");
    const recent = palette.getByRole("group", { name: "Recent" });
    const pick = async (name: string) => {
      await page.keyboard.press("ControlOrMeta+k");
      await palette.getByRole("combobox").fill(name);
      await palette
        .getByRole("option", { name: new RegExp(`^${name}`) })
        .first()
        .click();
      await expect(page).toHaveURL(new RegExp(`/${name.toLowerCase()}$`));
    };

    // A: a hidden page lands on Sessions.
    await page.goto("/workflows");
    await expect(page).toHaveURL(/\/sessions$/, { timeout: POLL_TIMEOUT });
    await expect(productLinks(nav)).toHaveText([/^Giveaway/, /^Sessions$/, /^Settings$/]);
    // The Sessions view mounts after its lazy chunk and only then folds the sidebar to
    // its icon rail. A switcher click before the fold waits forever on a hidden button.
    await expect(nav).toHaveAttribute("data-state", "collapsed");
    // A reload would drop this marker.
    await page.evaluate(() => {
      document.documentElement.dataset.e2eSameDocument = "1";
    });

    // The operator key: every page, and recent picks of Tasks and Schedules.
    await switchTo(page, "e2e user A", "e2e operator");
    await pick("Tasks");
    await pick("Schedules");
    // The switch mounts the Sessions view again, which keeps the sidebar to
    // its icon rail. Off Sessions the sidebar is full width again.
    await expandGroups(nav);
    await expect(nav.getByRole("link", { name: "Workflows", exact: true })).toBeVisible({
      timeout: POLL_TIMEOUT,
    });
    await page.keyboard.press("ControlOrMeta+k");
    await expect(recent.getByRole("option", { name: /Schedules/ })).toBeVisible();
    await expect(recent.getByRole("option", { name: /Tasks/ })).toBeVisible();
    await page.keyboard.press("Escape");

    // B: the page B cannot see sends B to its first page, Home.
    await switchTo(page, "e2e operator", "e2e user B");
    await expect(page).toHaveURL(/\/$/, { timeout: POLL_TIMEOUT });
    await expect(nav.getByRole("link", { name: "Home", exact: true })).toBeVisible();
    await expandGroups(nav);
    await expect(nav.getByRole("link", { name: "Tasks", exact: true })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Schedules", exact: true })).toHaveCount(0);
    await expect(nav.getByRole("link", { name: "Workflows", exact: true })).toHaveCount(0);
    // The operator's recents stay with the operator, Tasks too, which B sees.
    await page.keyboard.press("ControlOrMeta+k");
    await expect(palette.getByRole("combobox")).toBeVisible();
    await expect(recent.getByRole("option", { name: /Tasks/ })).toHaveCount(0);
    await expect(palette.getByRole("option", { name: /Schedules/ })).toHaveCount(0);
    await page.keyboard.press("Escape");

    // Back to the operator: its recents are still there.
    await switchTo(page, "e2e user B", "e2e operator");
    await page.keyboard.press("ControlOrMeta+k");
    await expect(recent.getByRole("option", { name: /Tasks/ })).toBeVisible({
      timeout: POLL_TIMEOUT,
    });
    await page.keyboard.press("Escape");

    await expect(page.locator("html")).toHaveAttribute("data-e2e-same-document", "1");
  });
});
