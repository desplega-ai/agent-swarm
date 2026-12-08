import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";

async function measureNodeCenter(page: Page, nodeId: string) {
  return page.evaluate((id) => {
    const canvas = document.querySelector(".react-flow")?.getBoundingClientRect();
    const node = document.querySelector(`[data-id="${id}"]`)?.getBoundingClientRect();
    if (!canvas || !node) return null;
    const nodeCenterRel = (node.left + node.right) / 2 - canvas.left;
    return {
      canvasWidth: canvas.width,
      nodeCenterRel,
      offset: Math.abs(nodeCenterRel - canvas.width / 2),
    };
  }, nodeId);
}

test("reduced motion: collapsing the Inspector refits and re-centers the graph", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  test.skip(!seed, "remote run without seed");
  await page.emulateMedia({ reducedMotion: "reduce" });

  const workflow = await api.post<{ id: string }>("/api/workflows", {
    name: "e2e reduced motion inspector refit",
    definition: {
      nodes: [
        {
          id: "step",
          type: "script",
          label: "Run check",
          config: { runtime: "bash", script: "echo ok" },
        },
      ],
    },
  });

  try {
    await page.goto(`/workflows/${workflow.id}`);
    const node = page.locator('[data-id="step"]');
    await expect(node).toBeVisible();
    await expect(page.getByTestId("workflow-inspector-panel")).toHaveCount(0);

    await expect
      .poll(async () => (await measureNodeCenter(page, "step"))?.offset ?? Infinity)
      .toBeLessThan(16);
    const initial = await measureNodeCenter(page, "step");
    expect(initial).not.toBeNull();
    const expandedWidth = initial!.canvasWidth;

    await node.click();
    await expect(page.getByTestId("workflow-inspector-panel")).toBeVisible();
    await expect
      .poll(async () => {
        const m = await measureNodeCenter(page, "step");
        return m != null && m.canvasWidth < expandedWidth - 200 && m.offset < 16;
      })
      .toBe(true);

    await page.getByTestId("close-inspector-button").click();
    await expect(page.getByTestId("workflow-inspector-panel")).toHaveCount(0);
    await expect
      .poll(async () => {
        const m = await measureNodeCenter(page, "step");
        return m != null && m.canvasWidth >= expandedWidth - 2 && m.offset < 16;
      })
      .toBe(true);
  } finally {
    const response = await page.request.delete(`${swarm.apiUrl}/api/workflows/${workflow.id}`, {
      headers: { Authorization: `Bearer ${swarm.apiKey}` },
    });
    expect(response.status()).toBe(204);
  }
});

test("header info popover shows metadata and keeps hover preview working after outside click", async ({
  page,
  api,
  seed,
  swarm,
}) => {
  test.skip(!seed, "remote run without seed");

  const workflow = await api.post<{ id: string }>("/api/workflows", {
    name: "e2e compact header info popover",
    description: "Triages pull requests and runs verification checks.",
    dir: "/workspace/repos/agent-swarm",
    vcsRepo: "desplega-ai/agent-swarm",
    definition: {
      nodes: [
        {
          id: "step",
          type: "script",
          label: "Run check",
          config: { runtime: "bash", script: "echo ok" },
        },
      ],
    },
  });

  try {
    await page.goto(`/workflows/${workflow.id}`);
    const trigger = page.getByTestId("workflow-info-trigger");
    await expect(trigger).toBeVisible();
    await expect(page.getByTestId("workflow-info-popover")).toHaveCount(0);

    await trigger.click();
    const popover = page.getByTestId("workflow-info-popover");
    await expect(popover).toBeVisible();
    await expect(popover).toContainText("Triages pull requests and runs verification checks.");
    await expect(popover).toContainText("/workspace/repos/agent-swarm");
    await expect(popover).toContainText("desplega-ai/agent-swarm");

    await page.getByRole("heading", { level: 1, name: "e2e compact header info popover" }).click();
    await expect(popover).toHaveCount(0);

    await trigger.hover();
    await expect(page.locator('[data-slot="tooltip-content"]')).toContainText(
      "Triages pull requests and runs verification checks.",
    );
  } finally {
    const response = await page.request.delete(`${swarm.apiUrl}/api/workflows/${workflow.id}`, {
      headers: { Authorization: `Bearer ${swarm.apiKey}` },
    });
    expect(response.status()).toBe(204);
  }
});
