import { describe, expect, mock, test } from "bun:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import type { AssetForkKind, ManagedBy, WhoamiGrants } from "../../api/types";
import { RoutesContext } from "../../lib/command-palette/routes-context";
import { GrantsContext, type GrantsState } from "../../lib/use-can";

// `bun test` cannot resolve the `@/` alias of apps/ui. Pre-import modules that
// are also reached by relative ESM imports so `mock.module` never calls
// `require()` on an async ESM module.
const libUtils = await import("../../lib/utils");
mock.module("@/lib/utils", () => libUtils);
const uiButton = await import("../ui/button");
mock.module("@/components/ui/button", () => uiButton);
mock.module("../../api/hooks/use-assets", () => ({
  useForkAsset: () => ({ isPending: false, mutateAsync: async () => ({}) }),
}));

const { ManagedNotice } = await import("./managed-notice");
const { ManagedByBadge } = await import("./managed-by-badge");

const managedBy: ManagedBy = {
  extensionId: "ext-1",
  extensionName: "daily-digest",
  operatorFields: ["enabled"],
};

const writer: WhoamiGrants = {
  grantsAll: false,
  verbs: ["schedule.write.any", "workflow.write.any", "script.global.write"],
  roles: ["member"],
  sections: ["schedules", "workflows", "scripts"],
};

const operatorTab: GrantsState = {
  operatorTab: true,
  pending: false,
  grants: undefined,
  fresh: true,
};
const tokenTab: GrantsState = { operatorTab: false, pending: false, grants: writer, fresh: true };

/** A guard element names the dashboard section that protects its route. */
function Guard(_: { section: string }) {
  return null;
}
const routes = [{ path: "/settings/extensions/:id", element: <Guard section="extensions" /> }];

function render(grants: GrantsState, node: ReactNode) {
  return renderToStaticMarkup(
    <MemoryRouter>
      <RoutesContext.Provider value={routes}>
        <GrantsContext.Provider value={grants}>{node}</GrantsContext.Provider>
      </RoutesContext.Provider>
    </MemoryRouter>,
  );
}

function notice(kind: AssetForkKind) {
  return <ManagedNotice managedBy={managedBy} kind={kind} id="asset-1" name="daily-digest-run" />;
}

describe("ManagedNotice Fork", () => {
  test("the bare operator key gets no automation Fork and a reason", () => {
    for (const kind of ["schedule", "workflow"] as const) {
      const html = render(operatorTab, notice(kind));
      expect(html).not.toContain(">Fork<");
      expect(html).toContain("The operator key cannot fork it. Use your own token.");
    }
  });

  test("a verified person with the grant gets automation Fork", () => {
    for (const kind of ["schedule", "workflow"] as const) {
      const html = render(tokenTab, notice(kind));
      expect(html).toContain("Fork");
      expect(html).not.toContain("The operator key cannot fork it.");
    }
  });

  test("the operator key keeps Fork on a script", () => {
    expect(render(operatorTab, notice("script"))).toContain("Fork this script");
  });
});

describe("ManagedNotice fields", () => {
  test("the notice names the asset key, not a bare key", () => {
    const html = render(
      tokenTab,
      <ManagedNotice
        managedBy={{ ...managedBy, operatorFields: ["enabled", "key"] }}
        kind="schedule"
        id="asset-1"
        name="daily-digest-run"
      />,
    );
    expect(html).toContain("You can change enabled state and asset key (group path).");
  });
});

describe("links to the owning extension", () => {
  test("a role that cannot see Extensions gets the name without a link", () => {
    const html = render(tokenTab, notice("schedule"));
    expect(html).toContain("daily-digest");
    expect(html).not.toContain('href="/settings/extensions/ext-1"');
    const badge = render(tokenTab, <ManagedByBadge managedBy={managedBy} />);
    expect(badge).toContain("daily-digest");
    expect(badge).not.toContain("href=");
  });

  test("a role that sees Extensions gets the link", () => {
    const html = render(operatorTab, notice("schedule"));
    expect(html).toContain('href="/settings/extensions/ext-1"');
    const badge = render(operatorTab, <ManagedByBadge managedBy={managedBy} />);
    expect(badge).toContain('href="/settings/extensions/ext-1"');
    expect(badge).not.toContain('target="_blank"');
  });

  test("a badge inside a form opens the extension in a new tab", () => {
    const badge = render(operatorTab, <ManagedByBadge managedBy={managedBy} newTab />);
    expect(badge).toContain('href="/settings/extensions/ext-1"');
    expect(badge).toContain('target="_blank"');
    expect(badge).toContain('rel="noopener noreferrer"');
    expect(badge).toContain('aria-label="Managed by extension daily-digest (opens in a new tab)"');
  });

  test("only the linked badge gets a touch tap area", () => {
    const classesOf = (html: string) => /class="([^"]*)"/.exec(html)?.[1].split(" ") ?? [];
    const linked = classesOf(render(operatorTab, <ManagedByBadge managedBy={managedBy} />));
    expect(linked).toContain("hit-area");
    expect(linked).toContain("pointer-coarse:overflow-visible");
    const plain = classesOf(render(tokenTab, <ManagedByBadge managedBy={managedBy} />));
    expect(plain).not.toContain("hit-area");
  });

  test("the linked badge keeps the case of the extension name", () => {
    const badge = render(operatorTab, <ManagedByBadge managedBy={managedBy} />);
    const classes = /class="([^"]*)"/.exec(badge)?.[1].split(" ") ?? [];
    expect(classes).toContain("normal-case");
    expect(classes).not.toContain("uppercase");
  });
});
