import { describe, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import type { SwarmConfig } from "../../api/types";
import type { ConfigCatalogEntry } from "../../lib/configuration-catalog";

// The test runner cannot resolve ui's `@/` alias (see review-ack.test.tsx), so
// each aliased module in this component's graph maps to its real file.
mock.module("@/api/hooks/status-query", () => require("../../api/hooks/status-query"));
mock.module("@/api/hooks/use-agents", () => require("../../api/hooks/use-agents"));
mock.module("@/api/hooks/use-config-api", () => require("../../api/hooks/use-config-api"));
mock.module("@/components/shared/image-preview", () => require("../shared/image-preview"));
mock.module("@/components/ui/badge", () => require("../ui/badge"));
mock.module("@/components/ui/button", () => require("../ui/button"));
mock.module("@/components/ui/dropdown-menu", () => require("../ui/dropdown-menu"));
mock.module("@/components/ui/info-tip", () => require("../ui/info-tip"));
mock.module("@/components/ui/input", () => require("../ui/input"));
mock.module("@/components/ui/label", () => require("../ui/label"));
mock.module("@/components/ui/select", () => require("../ui/select"));
mock.module("@/components/ui/switch", () => require("../ui/switch"));
mock.module("@/components/ui/textarea", () => require("../ui/textarea"));
mock.module("@/components/ui/tooltip", () => require("../ui/tooltip"));
mock.module("@/hooks/use-swarm-config", () => require("../../hooks/use-swarm-config"));
mock.module("@/hooks/use-url-search-state", () => require("../../hooks/use-url-search-state"));
mock.module("@/lib/agent-color", () => require("../../lib/agent-color"));
mock.module("@/lib/config", () => require("../../lib/config"));
mock.module("@/lib/configuration-values", () => require("../../lib/configuration-values"));
mock.module("@/lib/utils", () => require("../../lib/utils"));

const { TooltipProvider } = await import("../ui/tooltip");
const { ConfigurationRow } = await import("./configuration-row");

const RBAC: ConfigCatalogEntry = {
  key: "RBAC_ENABLED",
  label: "Enable RBAC",
  description: "Enforce role-based access control.",
  kind: "boolean",
  defaultValue: "true",
} as ConfigCatalogEntry;

function renderRow(saved: string | null, entry: ConfigCatalogEntry = RBAC, inEnv = true) {
  const client = new QueryClient();
  const configs: SwarmConfig[] =
    saved === null
      ? []
      : [
          {
            id: "c1",
            scope: "global",
            scopeId: null,
            key: entry.key,
            value: saved,
            isSecret: false,
            envPath: null,
            description: null,
            createdAt: "2026-09-26T00:00:00Z",
            lastUpdatedAt: "2026-09-26T00:00:00Z",
            encrypted: false,
            exportToEnv: true,
          },
        ];
  client.setQueryData(["configs", { scope: "global" }], { configs });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <ConfigurationRow entry={entry} inEnv={inEnv} />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

describe("ConfigurationRow remove-override action", () => {
  test("a saved value equal to the catalog default can still be removed", () => {
    // Deployment env RBAC_ENABLED=false + saved "true" (the default): the saved
    // row is the only thing holding RBAC on, so removing it must stay possible.
    expect(renderRow("true")).toContain("Remove the saved value for RBAC_ENABLED");
  });
});

describe("ConfigurationRow description", () => {
  test("the description stays on the page, the help moves to the tooltip", () => {
    const html = renderRow(
      null,
      {
        ...RBAC,
        description: "How often each worker runs the sweep. Deletion is permanent.",
        help: "Accepts 5 minutes to 24 hours.",
      },
      false,
    );
    const visible = html.replace(/<span class="sr-only">.*?<\/span>/g, "");
    expect(visible).toContain("Deletion is permanent.");
    expect(visible).toContain("What is this?");
    expect(visible).not.toContain("Accepts 5 minutes");
    // A screen reader still reads the help with the control.
    expect(html).toContain("Accepts 5 minutes to 24 hours.");
  });
});

describe("ConfigurationRow live state", () => {
  test("only a saved value the server has not loaded is flagged", () => {
    expect(renderRow("true", RBAC, false)).toContain("Not live yet");
    expect(renderRow("true", RBAC, true)).not.toContain("Not live yet");
    expect(renderRow(null, RBAC, true)).not.toContain("Not live yet");
  });
});
