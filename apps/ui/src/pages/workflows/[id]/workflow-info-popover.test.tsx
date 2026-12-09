import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode, useLayoutEffect } from "react";

// Ensure DOM globals exist before Radix / React DOM evaluate `Boolean(globalThis.document)`.
if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Root `bun test` does not resolve Vite's `@/` alias; map each aliased import
// with synchronous `require` factories (async factories can hang multi-file runs).
mock.module("@radix-ui/react-use-layout-effect", () => ({ useLayoutEffect }));
mock.module("@/lib/utils", () => require("../../../lib/utils"));
mock.module("@/lib/config", () => require("../../../lib/config"));
mock.module("@/components/ui/button", () => require("../../../components/ui/button"));
mock.module("@/components/ui/popover", () => require("../../../components/ui/popover"));
mock.module("@/components/ui/tooltip", () => require("../../../components/ui/tooltip"));
mock.module("@/components/shared/agent-link", () => ({
  AgentLink: ({ agentId }: { agentId: string }) => <a href={`/agents/${agentId}`}>lead-bot</a>,
}));
mock.module("@/components/shared/markdown-view", () => ({
  MarkdownView: ({ text }: { text: string }) => <div>{text}</div>,
}));

const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router-dom");
const { TooltipProvider } = await import("../../../components/ui/tooltip");
const { WorkflowInfoPopover } = await import("./workflow-info-popover");

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register();
});

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

let cleanup: (() => Promise<void>) | null = null;
afterEach(async () => {
  if (cleanup) {
    await cleanup();
    cleanup = null;
  }
  document.body.innerHTML = "";
});

async function mount(ui: ReactNode) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRoot(host);
  cleanup = async () => {
    await act(async () => root.unmount());
    host.remove();
    client.clear();
  };
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <TooltipProvider>{ui}</TooltipProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  return host;
}

describe("WorkflowInfoPopover", () => {
  test("renders nothing when description and metadata are absent or blank", async () => {
    const host = await mount(<WorkflowInfoPopover description="   " />);
    expect(host.querySelector('[data-testid="workflow-info-trigger"]')).toBeNull();
  });

  test("opens a popover showing description, creator link, dir, and repo", async () => {
    await mount(
      <WorkflowInfoPopover
        description="Triages pull requests and runs QA."
        createdByAgentId="agent-1"
        dir="/workspace/repos/agent-swarm"
        vcsRepo="desplega-ai/agent-swarm"
      />,
    );

    const trigger = document.querySelector<HTMLButtonElement>(
      '[data-testid="workflow-info-trigger"]',
    );
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector('[data-testid="workflow-info-popover"]')).toBeNull();

    await act(async () => {
      trigger?.click();
    });

    const popover = document.querySelector('[data-testid="workflow-info-popover"]');
    expect(popover).not.toBeNull();
    expect(trigger?.getAttribute("aria-expanded")).toBe("true");
    expect(popover?.textContent).toContain("Triages pull requests and runs QA.");
    expect(popover?.textContent).toContain("Created by");
    expect(popover?.textContent).toContain("lead-bot");
    expect(popover?.textContent).toContain("/workspace/repos/agent-swarm");
    expect(popover?.textContent).toContain("desplega-ai/agent-swarm");
    expect(popover?.querySelector('a[href="/agents/agent-1"]')).not.toBeNull();
  });

  test("renders when only metadata is present without a description", async () => {
    await mount(<WorkflowInfoPopover createdByAgentId="agent-1" />);

    const trigger = document.querySelector<HTMLButtonElement>(
      '[data-testid="workflow-info-trigger"]',
    );
    expect(trigger).not.toBeNull();

    await act(async () => {
      trigger?.click();
    });

    const popover = document.querySelector('[data-testid="workflow-info-popover"]');
    expect(popover?.textContent).toContain("Created by");
    expect(popover?.textContent).toContain("lead-bot");
  });

  test("shows the hover tooltip on the first hover after clicking outside to dismiss", async () => {
    await mount(
      <div>
        <h1>Workflow heading</h1>
        <WorkflowInfoPopover description="Triages pull requests and runs QA." />
      </div>,
    );

    const trigger = document.querySelector<HTMLButtonElement>(
      '[data-testid="workflow-info-trigger"]',
    );
    const heading = document.querySelector("h1");
    expect(trigger).not.toBeNull();
    expect(heading).not.toBeNull();

    // Open popover by clicking trigger.
    await act(async () => {
      trigger?.click();
    });
    expect(document.querySelector('[data-testid="workflow-info-popover"]')).not.toBeNull();

    // Dismiss by clicking outside on the page heading.
    await act(async () => {
      heading?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
      heading?.click();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(document.querySelector('[data-testid="workflow-info-popover"]')).toBeNull();

    // Hovering the trigger once should open the tooltip preview immediately.
    await act(async () => {
      trigger?.dispatchEvent(
        new PointerEvent("pointerenter", { bubbles: true, pointerType: "mouse" }),
      );
      trigger?.dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse" }),
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const tooltip = document.querySelector('[data-slot="tooltip-content"]');
    expect(tooltip?.textContent).toContain("Triages pull requests and runs QA.");
  });
});
