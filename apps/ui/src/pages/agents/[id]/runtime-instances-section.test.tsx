import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { RuntimeInstance } from "../../../api/types";

// The root-level test run cannot resolve ui's `@/` alias (same pattern as client.test.tsx).
mock.module("@/lib/utils", () => require("../../../lib/utils"));
mock.module("@/lib/relative-time", () => require("../../../lib/relative-time"));
mock.module("@/lib/runtime-instances", () => require("../../../lib/runtime-instances"));
mock.module("@/components/ui/tooltip", () => require("../../../components/ui/tooltip"));
mock.module("@/components/shared/meta-items", () =>
  require("../../../components/shared/meta-items"),
);
mock.module("@/components/ui/badge", () => require("../../../components/ui/badge"));
mock.module("@/components/ui/button", () => require("../../../components/ui/button"));
mock.module("@/components/ui/card", () => require("../../../components/ui/card"));
mock.module("@/components/ui/info-row", () => require("../../../components/ui/info-row"));
mock.module("@/components/ui/info-tip", () => require("../../../components/ui/info-tip"));
mock.module("@/components/ui/input", () => require("../../../components/ui/input"));
mock.module("@/components/ui/skeleton", () => require("../../../components/ui/skeleton"));
mock.module("@/components/ui/alert-callout", () => require("../../../components/ui/alert-callout"));
mock.module("@/hooks/use-copy-to-clipboard", () => require("../../../hooks/use-copy-to-clipboard"));
mock.module("@/api/hooks/use-agents", () => ({
  useAgentRuntimeInstances: () => ({ data: undefined, isLoading: false, isError: false }),
  useUpdateAgentMaxTasks: () => ({ mutate: () => {}, isPending: false }),
}));

const { TooltipProvider } = await import("../../../components/ui/tooltip");
const { RuntimeInstancesPanel } = await import("./runtime-instances-section");
type RuntimeInstancesPanelProps = Parameters<typeof RuntimeInstancesPanel>[0];

function instance(overrides: Partial<RuntimeInstance> = {}): RuntimeInstance {
  const now = new Date().toISOString();
  return {
    id: "a93f0000-1111-2222-3333-44445555ffff",
    agentId: "agent-1",
    status: "active",
    reportedSlots: 1,
    credentialReady: null,
    lastSeenAt: now,
    createdAt: now,
    updatedAt: now,
    isLive: true,
    ...overrides,
  };
}

function renderPanel(overrides: Partial<RuntimeInstancesPanelProps> = {}): string {
  return renderToStaticMarkup(
    <TooltipProvider>
      <RuntimeInstancesPanel
        maxTasks={4}
        instances={[]}
        staleThresholdMinutes={5}
        isLoading={false}
        isError={false}
        onSaveMaxTasks={() => {}}
        savingMaxTasks={false}
        {...overrides}
      />
    </TooltipProvider>,
  );
}

describe("RuntimeInstancesPanel", () => {
  test("summary counts only live runtimes and labels slots as reported capacity", () => {
    const html = renderPanel({
      instances: [
        instance({ id: "aaaa1111-0000-0000-0000-000000000000", reportedSlots: 2 }),
        instance({ id: "bbbb2222-0000-0000-0000-000000000000", reportedSlots: 1 }),
        instance({
          id: "cccc3333-0000-0000-0000-000000000000",
          reportedSlots: 4,
          isLive: false,
        }),
      ],
    });
    expect(html).toContain("2 live");
    expect(html).toContain("3 slots reported");
  });
});
