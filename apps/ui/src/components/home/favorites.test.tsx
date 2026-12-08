import { afterAll, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, useState } from "react";
import { MemoryRouter } from "react-router-dom";

GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(async () => GlobalRegistrator.unregister());

mock.module("@/lib/utils", () => require("../../lib/utils"));
mock.module("@/lib/home-favorites", () => require("../../lib/home-favorites"));
mock.module("@/lib/session-groups", () => require("../../lib/session-groups"));
mock.module("@/lib/command-palette/routes-context", () =>
  require("../../lib/command-palette/routes-context"),
);
mock.module("@/components/ui/button", () => require("../ui/button"));
mock.module("@/components/ui/skeleton", () => require("../ui/skeleton"));
mock.module("@/components/ui/tooltip", () => require("../ui/tooltip"));
mock.module("@/components/shared/task-status-icon", () => require("../shared/task-status-icon"));
mock.module("@/api/hooks/use-apps", () => ({ useApp: () => ({}) }));
mock.module("@/api/hooks/use-favorites", () => ({ useFavorites: () => ({}) }));
mock.module("@/api/hooks/use-pages", () => ({ usePageMeta: () => ({}) }));
mock.module("@/api/hooks/use-schedules", () => ({ useScheduledTask: () => ({}) }));
mock.module("@/api/hooks/use-session-tree", () => ({ useSessionTree: () => ({}) }));
mock.module("@/api/hooks/use-workflows", () => ({ useWorkflow: () => ({}) }));
mock.module("@/contexts/current-user-context", () => ({ useCurrentUser: () => ({}) }));

const { createRoot } = await import("react-dom/client");
const { TooltipProvider } = await import("../ui/tooltip");
const { FavoritesView } = await import("./favorites");

function ControlledFavorites() {
  const [collapsed, setCollapsed] = useState(false);
  return (
    <MemoryRouter>
      <TooltipProvider>
        <FavoritesView
          favorites={[]}
          state={{
            data: [],
            isLoading: false,
            isError: false,
            errorUpdateCount: 0,
            refetch: () => {},
          }}
          collapsed={collapsed}
          onToggleCollapse={() => setCollapsed((prev) => !prev)}
          compactRail={collapsed}
        />
      </TooltipProvider>
    </MemoryRouter>
  );
}

describe("FavoritesView focus transfer", () => {
  test("preserves keyboard focus across collapse into the compact rail and back", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(<ControlledFavorites />);
      });

      const expandedToggle = container.querySelector<HTMLButtonElement>(
        "button[aria-expanded='true']",
      );
      expect(expandedToggle).not.toBeNull();
      expandedToggle?.focus();
      expect(document.activeElement).toBe(expandedToggle);

      await act(async () => {
        expandedToggle?.click();
      });

      const collapsedToggle = container.querySelector<HTMLButtonElement>(
        "button[aria-label='Expand Favorites']",
      );
      expect(collapsedToggle).not.toBeNull();
      expect(document.activeElement).toBe(collapsedToggle);
      expect(document.activeElement).not.toBe(document.body);

      await act(async () => {
        collapsedToggle?.click();
      });

      const reExpandedToggle = container.querySelector<HTMLButtonElement>(
        "button[aria-expanded='true']",
      );
      expect(reExpandedToggle).not.toBeNull();
      expect(document.activeElement).toBe(reExpandedToggle);
      expect(document.activeElement).not.toBe(document.body);
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  test("falls back to HomeWidget uncontrolled collapse when onToggleCollapse is omitted", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    localStorage.removeItem("agent-swarm-home-collapsed:favorites");

    try {
      await act(async () => {
        root.render(
          <MemoryRouter>
            <TooltipProvider>
              <FavoritesView
                favorites={[]}
                state={{
                  data: [],
                  isLoading: false,
                  isError: false,
                  errorUpdateCount: 0,
                  refetch: () => {},
                }}
              />
            </TooltipProvider>
          </MemoryRouter>,
        );
      });

      const toggle = container.querySelector<HTMLButtonElement>("button[aria-expanded='true']");
      expect(toggle).not.toBeNull();

      await act(async () => {
        toggle?.click();
      });

      expect(container.querySelector("button[aria-expanded='false']")).not.toBeNull();
    } finally {
      await act(async () => {
        root.unmount();
      });
      localStorage.removeItem("agent-swarm-home-collapsed:favorites");
      container.remove();
    }
  });
});
