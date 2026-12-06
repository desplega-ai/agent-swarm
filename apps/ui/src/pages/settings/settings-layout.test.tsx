import { afterEach, describe, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import type { WhoamiGrants } from "../../api/types";
import { GrantsContext } from "../../lib/use-can";

let rolesSupported = true;
mock.module("@/api/hooks/use-feature-gate", () => ({
  useFeatureGate: () => ({ supported: rolesSupported }),
  useVersionGate: () => () => rolesSupported,
}));
mock.module("@/api/hooks/use-onboarding", () => ({
  isOnboardingOpen: () => false,
  useOnboarding: () => ({ data: null }),
  useOnboardingOwnsFirstRun: () => false,
}));
mock.module("@/lib/deployment-config", () => ({ isDemoMode: false }));
mock.module("@/lib/runtime-pools", () => ({ useRuntimePoolsGate: () => ({ open: false }) }));
mock.module("@/components/shared/animated-reveal", () =>
  require("../../components/shared/animated-reveal"),
);
mock.module("@/components/shared/beta-tag", () => ({ BetaTag: () => null }));
mock.module("@/components/shared/section-tabs", () =>
  require("../../components/shared/section-tabs"),
);
mock.module("@/components/ui/button", () => ({
  Button: ({ children }: { children: React.ReactNode }) => children,
}));
mock.module("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => children,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => children,
  TooltipContent: () => null,
}));
mock.module("@/hooks/use-url-search-state", () => require("../../hooks/use-url-search-state"));
mock.module("@/lib/utils", () => require("../../lib/utils"));
mock.module("@/lib/use-can", () => require("../../lib/use-can"));
/** A user-token tab's grants. Undefined: an operator-key tab, which sees everything. */
let grants: WhoamiGrants | undefined;

const { SettingsLayout } = await import("./settings-layout");

function render() {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <GrantsContext.Provider value={{ operatorTab: !grants, pending: false, grants, fresh: true }}>
        <MemoryRouter initialEntries={["/settings/configuration"]}>
          <SettingsLayout />
        </MemoryRouter>
      </GrantsContext.Provider>
    </QueryClientProvider>,
  );
}

/** The label `<span>`s of the rail links, in order. */
function railLabels(html: string): string[] {
  return [...html.matchAll(/<span class="min-w-0 truncate">([^<]+)<\/span>/g)].map(
    (match) => match[1] ?? "",
  );
}

describe("SettingsLayout", () => {
  afterEach(() => {
    grants = undefined;
    rolesSupported = true;
  });

  test("the side rail only shows from lg, so tablet widths keep the content column", () => {
    const html = render();
    expect(html).toContain("hidden lg:block");
    expect(html).not.toContain("md:block");
  });

  test("an admin sees the admin-only pages", () => {
    const html = render();
    expect(html).toContain("Secrets");
    expect(html).toContain("Configuration");
  });

  test("a role that lists no Settings page sees only Servers and Appearance", () => {
    grants = { grantsAll: false, verbs: [], roles: ["requester"], sections: ["sessions"] };
    const html = render();
    expect(railLabels(html)).toEqual(["Servers", "Appearance"]);
    expect(html).not.toContain(">Advanced<");
  });

  test("an older API without page lists keeps a Requester on Servers and Appearance", () => {
    grants = { grantsAll: false, verbs: [], roles: ["requester"] };
    expect(railLabels(render())).toEqual(["Servers", "Appearance"]);
  });

  test("a role sees the Settings pages it lists, and never the admin-only Models", () => {
    grants = {
      grantsAll: false,
      verbs: [],
      roles: ["ops"],
      sections: ["configuration", "repos", "playground"],
    };
    const html = render();
    const rail = html.slice(html.indexOf('aria-label="Settings" class="flex flex-col'));
    expect(railLabels(rail)).toEqual([
      "Servers",
      "Appearance",
      "Configuration",
      "Repos",
      "Playground",
    ]);
  });

  test("an older API hides Roles", () => {
    rolesSupported = false;
    const html = render();
    expect(html).toContain("People");
    expect(html).not.toContain("Roles");
  });

  test("an admin sees the rail in flyout order, with the Advanced group last", () => {
    const html = render();
    // The mobile tab strip repeats the labels; read the desktop rail only.
    const rail = html.slice(html.indexOf('aria-label="Settings" class="flex flex-col'));
    expect(railLabels(rail)).toEqual([
      "Servers",
      "People",
      "Roles",
      "Appearance",
      "Configuration",
      "Models",
      "Extensions",
      "Repos",
      "Debug",
      "Fun stuff",
      "Secrets",
      "Templates",
      "Playground",
      "Fetch credentials",
    ]);
    expect(rail.indexOf(">Advanced<")).toBeLessThan(rail.indexOf("Secrets"));
    expect(rail.indexOf(">Advanced<")).toBeGreaterThan(rail.indexOf("Debug"));
    expect(html).not.toContain("Provider keys");
    expect(html).not.toContain("Integrations");
  });
});
