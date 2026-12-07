import { describe, expect, mock, test } from "bun:test";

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
const { redirectTarget } = await import("./route-redirect");

describe("redirectTarget", () => {
  test("keeps the incoming query and hash", () => {
    expect(redirectTarget("/b", { search: "?x=1&y=2", hash: "#h" })).toBe("/b?x=1&y=2#h");
  });
});
