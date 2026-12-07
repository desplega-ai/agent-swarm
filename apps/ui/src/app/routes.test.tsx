import { describe, expect, mock, test } from "bun:test";
import { isValidElement } from "react";
import type { RouteObject } from "react-router-dom";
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
  navEntries,

  resolveSections,
  sectionsOfHref,
} = await import("../lib/command-palette/route-meta");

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
