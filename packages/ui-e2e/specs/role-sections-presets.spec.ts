import { expect, test } from "../fixtures";
import {
  EVERYDAY,
  POLL_TIMEOUT,
  PREFIX,
  type Role,
  type RolesResponse,
  ready,
  SECTION_PATHS,
  sectionsPerson,
  whoamiOk,
} from "./role-sections-shared";

const REQUESTER = {
  "sessions-tasks": "manage",
  files: "manage",
  pages: "view",
  apps: "view",
  approvals: "view",
  "agents-runtime": "view",
};
const BUILDER = {
  ...REQUESTER,
  apps: "manage",
  automations: "manage",
  skills: "manage",
  scripts: "manage",
  memory: "manage",
};

/** The presets of the role editor. `sections: "all"` lists every page of every area. */
const PRESETS: { name: string; areas: Record<string, string>; sections: string[] | "all" }[] = [
  { name: "sessions-only", areas: { "sessions-tasks": "manage" }, sections: ["sessions"] },
  { name: "requester", areas: REQUESTER, sections: EVERYDAY },
  {
    name: "viewer",
    areas: { ...REQUESTER, "sessions-tasks": "view", files: "view" },
    sections: EVERYDAY,
  },
  {
    name: "builder",
    areas: BUILDER,
    sections: [...EVERYDAY, "schedules", "workflows", "skills", "scripts", "memory"],
  },
  {
    name: "operator",
    areas: {
      ...BUILDER,
      integrations: "manage",
      "agents-runtime": "manage",
      configuration: "manage",
      "usage-budgets": "manage",
    },
    sections: "all",
  },
  { name: "blank", areas: {}, sections: [] },
];

test.describe("role presets @local", () => {
  let userId = "";
  sectionsPerson((id) => {
    userId = id;
  });

  // A test per preset, so the walks spread over the workers.
  for (const preset of PRESETS) {
    test(`every page the ${preset.name} preset lists loads with no 403`, async ({
      api,
      asUser,
    }) => {
      test.setTimeout(360_000);
      // Open the runtime pools gate, so its page is part of the walk.
      await api.put("/api/config", {
        scope: "global",
        key: "RUNTIME_POOLS_ENABLED",
        value: "true",
      });
      try {
        await expect
          .poll(
            async () =>
              (await api.get<{ runtime_pools: { enabled: boolean } }>("/status")).runtime_pools
                .enabled,
          )
          .toBe(true);
        const { areas } = await api.get<RolesResponse>("/api/rbac/roles");
        const everyPage = areas.flatMap((area) => area.pages);
        const page = await (await asUser(userId)).open();
        const refused: string[] = [];
        page.on("response", (response) => {
          if (response.status() === 403 && new URL(response.url()).pathname.startsWith("/api")) {
            refused.push(`${response.request().method()} ${new URL(response.url()).pathname}`);
          }
        });

        const name = `${PREFIX}${preset.name}`;
        const sections = preset.sections === "all" ? everyPage : preset.sections;
        await api.post<Role>("/api/rbac/roles", { name, areas: preset.areas, sections });
        await api.put(`/api/users/${userId}/roles`, { roles: [name] });

        if (sections.length === 0) {
          // Nothing listed: Appearance, which never redirects.
          refused.length = 0;
          const whoami = whoamiOk(page);
          await page.goto("/");
          await whoami;
          await expect(page).toHaveURL(/\/settings\/appearance$/, { timeout: POLL_TIMEOUT });
          await page.waitForTimeout(1_500);
          expect(new URL(page.url()).pathname).toBe("/settings/appearance");
          expect(refused, `${preset.name} on /`).toEqual([]);
        }
        for (const section of sections) {
          const path = SECTION_PATHS[section];
          expect(path, `a path for ${section}`).toBeDefined();
          refused.length = 0;
          const whoami = whoamiOk(page);
          await page.goto(path);
          await whoami;
          await expect(ready(page, path), `${preset.name} renders ${path}`).toBeVisible({
            timeout: POLL_TIMEOUT,
          });
          // Long enough for the page's first reads to land.
          await page.waitForTimeout(1_500);
          expect(new URL(page.url()).pathname, `${preset.name} stays on ${path}`).toBe(path);
          expect(refused, `${preset.name} on ${path}`).toEqual([]);
        }
      } finally {
        const { configs } = await api.get<{ configs: { id: string; key: string }[] }>(
          "/api/config?scope=global",
        );
        const flag = configs.find((config) => config.key === "RUNTIME_POOLS_ENABLED");
        if (flag) await api.delete(`/api/config/${flag.id}`);
      }
    });
  }
});
