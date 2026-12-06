import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { MotionGlobalConfig } from "motion/react";
import { act, useLayoutEffect } from "react";
import type { Agent, AgentSlackIcon } from "../../api/types";

// A DOM for the interaction tests; removed after this file so other files keep
// their server-render environment.
GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// react-dom reads the DOM when it first loads: import it after the DOM exists.
const { createRoot } = await import("react-dom/client");
mock.module("@radix-ui/react-use-layout-effect", () => ({ useLayoutEffect }));
// happy-dom rejects the status icon's cancelled Web Animations.
MotionGlobalConfig.skipAnimations = true;
afterAll(async () => {
  MotionGlobalConfig.skipAnimations = false;
  await GlobalRegistrator.unregister();
});

let writes: (AgentSlackIcon | null | undefined)[] = [];
let writeGate: Promise<void> | null = null;
// Mocks of shared modules keep every export of the real module (see task-effort-field.test.tsx).
mock.module("@/lib/config", () => require("../../lib/config"));
mock.module("@/api/hooks/use-agents", () => ({
  ...require("../../api/hooks/use-agents"),
  useUpdateAgentProfile: () => ({
    mutateAsync: async ({ profile }: { profile: { slackIcon?: AgentSlackIcon | null } }) => {
      writes.push(profile.slackIcon);
      if (writeGate) await writeGate;
    },
  }),
}));
let appIconUrl: string | null = null;
for (const [alias, path] of [
  ["@/api/client", "../../api/client"],
  ["@/api/hooks/status-query", "../../api/hooks/status-query"],
  ["@/lib/env-presence-batch", "../../lib/env-presence-batch"],
] as const) {
  mock.module(alias, () => require(path));
}
mock.module("@/api/hooks/use-integrations-meta", () => ({
  ...require("../../api/hooks/use-integrations-meta"),
  useSlackAppIcon: () => ({ data: { imageUrl: appIconUrl } }),
}));
for (const [alias, path] of [
  ["@/lib/utils", "../../lib/utils"],
  ["@/components/ui/badge", "../ui/badge"],
  ["@/lib/slack-icon", "../../lib/slack-icon"],
  ["@/hooks/use-autosave", "../../hooks/use-autosave"],
  ["@/components/shared/image-with-fallback", "./image-with-fallback"],
  ["@/components/shared/status-icon", "./status-icon"],
  ["@/components/ui/button", "../ui/button"],
  ["@/components/ui/input", "../ui/input"],
  ["@/components/ui/tooltip", "../ui/tooltip"],
] as const) {
  mock.module(alias, () => require(path));
}

const { AgentSlackIconField } = await import("./agent-slack-icon-field");
const { TooltipProvider } = await import("../ui/tooltip");

const agent = {
  id: "agent-1",
  name: "Owl",
  isLead: false,
  status: "idle",
  slackIcon: { type: "emoji", emoji: ":bee:" },
} as Agent;

const wait = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

async function mount(subject: Agent = agent) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <TooltipProvider>
        <AgentSlackIconField agent={subject} />
      </TooltipProvider>,
    ),
  );
  const input = container.querySelector("input") as HTMLInputElement;
  const button = (text: string) =>
    [...container.querySelectorAll("button")].find((b) => b.textContent === text);
  return {
    container,
    input,
    preview: () => container.querySelector('[role="img"], img, [data-slot="badge"], .font-mono'),
    type: (value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
          input,
          value,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }),
    blur: () => act(async () => input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }))),
    reset: () => act(async () => button("Reset to default")?.click()),
    useApp: () => act(async () => button("Use Slack app icon")?.click()),
    hasAppButton: () => Boolean(button("Use Slack app icon")),
    unmount: () => act(async () => root.unmount()),
  };
}

describe("AgentSlackIconField saves", () => {
  beforeEach(() => {
    writes = [];
    writeGate = null;
    appIconUrl = null;
  });

  test("Reset during a pending debounce stores only null", async () => {
    const field = await mount();
    await field.type(":owl:");
    await field.reset();
    await wait(1000);
    expect(writes).toEqual([null]);
    expect(field.input.value).toBe("");
    await field.unmount();
  });

  test("a newer edit during an in-flight save is stored after it", async () => {
    let release = () => {};
    writeGate = new Promise((resolve) => {
      release = resolve;
    });
    const field = await mount();
    await field.type(":owl:");
    await field.blur();
    await field.type(":fox:");
    await field.blur();
    await act(async () => release());
    await wait(50);
    expect(writes).toEqual([
      { type: "emoji", emoji: ":owl:" },
      { type: "emoji", emoji: ":fox:" },
    ]);
    await field.unmount();
  });
});

describe("AgentSlackIconField preview", () => {
  const withIcon = (slackIcon: AgentSlackIcon | null, extra: Partial<Agent> = {}) =>
    ({ ...agent, slackIcon, ...extra }) as Agent;

  test("a URL shows the image, without a referrer", async () => {
    const field = await mount(withIcon({ type: "url", url: "https://example.com/owl.png" }));
    const img = field.preview() as HTMLImageElement;
    expect(img.getAttribute("src")).toBe("https://example.com/owl.png");
    expect(img.getAttribute("referrerpolicy")).toBe("no-referrer");
    await field.unmount();
  });
});
