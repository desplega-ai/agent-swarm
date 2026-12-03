import { describe, expect, mock, test } from "bun:test";
import { isValidElement } from "react";
import type { RouteObject } from "react-router-dom";
import { DASHBOARD_SECTION_IDS } from "../../../../src/rbac/sections";
import type { RouteHandle, RouteSection } from "../lib/command-palette/route-meta";

// `bun test` cannot resolve ui's `@/` alias. Stub the modules `routes.tsx`
// imports eagerly; the lazy page imports never run.
const Stub = () => null;
mock.module("@/components/layout/root-layout", () => ({ RootLayout: Stub }));
mock.module("@/components/shared/app-update-prompt", () => ({ lazyRoute: () => Stub }));
mock.module("@/components/shared/hive-loading-screen", () => ({ HiveLoadingScreen: Stub }));
mock.module("@/pages/settings/settings-layout", () => ({ SettingsLayout: Stub }));
mock.module("@/components/layout/section-route", () => ({ SectionRoute: Stub }));
mock.module("@/pages/usage/usage-layout", () => ({ UsageLayout: Stub }));
mock.module("@/components/link-preview/link-preview-state", () => ({ LinkPreviewScope: Stub }));

const { appRoutes } = await import("./routes");
const { canSeeSomeWithGrants } = await import("../lib/use-can");
const {
  missingNavMetadata,
  missingSearchProviders,
  navEntries,
  nav,
  resolveSections,
  sectionsOfHref,
  unlisted,
} = await import("../lib/command-palette/route-meta");

const icon = (() => null) as unknown as Parameters<typeof nav>[0]["icon"];

describe("Cmd+K route metadata", () => {
  // The "can't forget" guard: a new static route must say how it appears in Cmd+K.
  test("every static route has palette metadata or an opt-out reason", () => {
    expect(missingNavMetadata(appRoutes)).toEqual([]);
  });

  // An entity list (`/x` with `/x/:id`) must name a search provider or say why not.
  test("every entity list route has a search provider or an opt-out reason", () => {
    expect(missingSearchProviders(appRoutes)).toEqual([]);
  });

  test("the guards catch a route without metadata (positive control)", () => {
    const routes: RouteObject[] = [
      {
        path: "/",
        children: [
          { index: true, handle: nav({ title: "Home", icon }) },
          { path: "widgets", handle: nav({ title: "Widgets", icon }) },
          { path: "widgets/:id" },
          { path: "gadgets" },
          { path: "old", handle: unlisted("redirect") },
          { path: "settings", children: [{ path: "x/:id?", handle: unlisted("ok") }] },
        ],
      },
    ];
    expect(missingNavMetadata(routes)).toEqual(["/gadgets"]);
    expect(missingSearchProviders(routes)).toEqual(["/widgets", "/settings/x/:id?"]);
  });

  test("an unknown provider id is reported", () => {
    const routes: RouteObject[] = [
      { path: "/a", handle: { palette: { title: "A", icon }, search: ["nope" as "tasks"] } },
    ];
    expect(missingSearchProviders(routes)).toEqual(['/a (unknown provider "nope")']);
  });

  test("Go to lists the surfaces the old palette forgot", () => {
    const titles = navEntries(appRoutes).map((entry) => entry.title);
    for (const title of [
      "Workflows",
      "Apps",
      "Scripts",
      "Skills",
      "Memory",
      "People",
      "Templates",
      "Approvals",
      "Sessions",
      "Files",
      "Secrets",
    ]) {
      expect(titles).toContain(title);
    }
    const paths = navEntries(appRoutes).map((entry) => entry.path);
    expect(paths).toContain("/settings/extensions");
    expect(paths).not.toContain("/connections");
    expect(paths).not.toContain("/mcp-servers");
    expect(paths).not.toContain("/settings/api-keys");
    expect(paths).not.toContain("/settings/integrations");
    expect(paths).not.toContain("/settings");
    expect(new Set(paths).size).toBe(paths.length);
  });

  test("Connect pages and their moved entries resolve to the new paths", () => {
    const byTitle = new Map(navEntries(appRoutes).map((entry) => [entry.title, entry]));
    const expected: Array<[string, string, string | undefined]> = [
      ["Channels", "/integrations/channels", "Connect"],
      ["Tools", "/integrations/tools", "Connect"],
      ["AI providers", "/integrations/ai", "Connect"],
      ["MCP servers", "/integrations/tools/mcp-servers", "Connect"],
      ["Script connections", "/integrations/tools/connections", "Connect"],
      ["OAuth apps", "/integrations/tools/oauth-apps", "Connect"],
      ["Templates", "/templates", undefined],
      ["Servers", "/settings/connections", "Settings"],
      ["Playground", "/settings/connection-playground", "Settings"],
      ["Fetch credentials", "/settings/fetch-credentials", "Settings"],
    ];
    for (const [title, path, parent] of expected) {
      const entry = byTitle.get(title);
      expect({ title, path: entry?.path, parent: entry?.parent }).toEqual({ title, path, parent });
    }
    for (const [title, section] of [
      ["Channels", "channels"],
      ["Tools", "tools"],
      ["AI providers", "ai-providers"],
      ["MCP servers", "tools"],
    ]) {
      expect({ title, section: byTitle.get(title)?.section }).toEqual({ title, section });
    }
  });
});

describe("page sections", () => {
  /**
   * `[path, section of its palette entry, section of its SectionRoute]` for
   * every route. Only `SectionRoute` elements carry a `section` prop. (Bun
   * mocks leak across files, so the stub's identity is not stable.)
   */
  function guards(routes: readonly RouteObject[], parent = ""): Array<[string, unknown, unknown]> {
    return routes.flatMap((route) => {
      const path = route.index ? parent || "/" : `${parent}/${route.path ?? ""}`.replace("//", "/");
      const element = route.element;
      const guarded = isValidElement<{ section?: unknown }>(element)
        ? element.props.section
        : undefined;
      const listed = (route.handle as RouteHandle | undefined)?.palette?.section;
      return [
        [path, listed, guarded] as [string, unknown, unknown],
        ...guards(route.children ?? [], path),
      ];
    });
  }

  test("a page whose palette entry names a section is guarded by that section", () => {
    const wrong = guards(appRoutes).filter(([, listed, guarded]) => listed && listed !== guarded);
    expect(wrong).toEqual([]);
  });

  test("every section has a page in Go to", () => {
    const listed = new Set(navEntries(appRoutes).map((entry) => entry.section));
    expect(DASHBOARD_SECTION_IDS.filter((id) => !listed.has(id))).toEqual([]);
  });

  test("the pages open to everyone are not guarded", () => {
    const open = guards(appRoutes).filter(([path]) =>
      [
        "/setup",
        "/connect",
        "/join",
        "/settings/appearance",
        "/settings/connections",
        "/*",
      ].includes(path),
    );
    expect(open.map(([path, , guarded]) => [path, guarded])).toEqual([
      ["/setup", undefined],
      ["/connect", undefined],
      ["/join", undefined],
      ["/settings/connections", undefined],
      ["/settings/appearance", undefined],
      ["/*", undefined],
    ]);
  });

  test("a detail page takes the section of its list page", () => {
    const lists = navEntries(appRoutes).filter((entry) => entry.section && entry.path !== "/");
    const wrong = guards(appRoutes).flatMap(([path, , guarded]) => {
      if (!path.includes(":")) return [];
      const list = lists
        .filter((entry) => path.startsWith(`${entry.path}/`))
        .sort((a, b) => b.path.length - a.path.length)[0];
      if (!list?.section) return [];
      const sections = guarded ? resolveSections(guarded as RouteSection, { id: "x" }) : undefined;
      return sections?.includes(list.section) ? [] : [`${path}: ${String(sections)}`];
    });
    expect(wrong).toEqual([]);
  });

  test("a link resolves to the guard of the page it opens", () => {
    expect(sectionsOfHref(appRoutes, "/")).toEqual(["home"]);
    expect(sectionsOfHref(appRoutes, "/tasks?status=failed")).toEqual(["tasks"]);
    expect(sectionsOfHref(appRoutes, "/tasks/abc")).toEqual(["tasks", "sessions"]);
    expect(sectionsOfHref(appRoutes, "/tasks/abc/lineage")).toEqual(["tasks", "sessions"]);
    expect(sectionsOfHref(appRoutes, "/usage/savings")).toEqual(["usage"]);
    expect(sectionsOfHref(appRoutes, "/workflows/abc#run")).toEqual(["workflows"]);
    expect(sectionsOfHref(appRoutes, "/integrations/slack")).toEqual(["channels"]);
    expect(sectionsOfHref(appRoutes, "/integrations/github")).toEqual(["tools"]);
    expect(sectionsOfHref(appRoutes, "/integrations/nope")).toEqual([
      "channels",
      "tools",
      "ai-providers",
    ]);
    expect(sectionsOfHref(appRoutes, "/settings/connections")).toBeUndefined();
  });

  test("a role with Configuration can neither find nor open Models", () => {
    const ops = {
      grantsAll: false,
      verbs: [],
      roles: ["ops"],
      sections: ["configuration" as const],
    };
    const known = { operatorTab: false, pending: false };
    const models = navEntries(appRoutes).find((entry) => entry.title === "Models");
    expect(canSeeSomeWithGrants(ops, models?.section && [models.section], known)).toBe(false);
    expect(canSeeSomeWithGrants(ops, sectionsOfHref(appRoutes, "/settings/models"), known)).toBe(
      false,
    );
    expect(
      canSeeSomeWithGrants(ops, sectionsOfHref(appRoutes, "/settings/configuration"), known),
    ).toBe(true);
    expect(sectionsOfHref(appRoutes, "/sessionsx")).toBeUndefined();
    expect(sectionsOfHref(appRoutes, "https://example.com/tasks")).toBeUndefined();
  });
});
