import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, useLayoutEffect, useSyncExternalStore } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Agent, ModelProfile, ModelProfileCheckResult } from "../../api/types";
import {
  loadModelsSnapshot,
  modelsSnapshot,
  resetModelsSnapshotForTests,
  subscribeModelsSnapshot,
} from "../../lib/models-snapshot";
import type { GrantsState } from "../../lib/use-can";

// The UI loads the models.dev snapshot lazily; these assertions read it.
await loadModelsSnapshot();

// A DOM for the interaction tests at the end; removed after this file so other
// files keep their server-render environment.
GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// react-dom reads the DOM when it first loads: import it after the DOM exists
// (a static import would load it first and leave later files without events).
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router-dom");
// Radix picks a no-op layout effect when it first loads with no document.
mock.module("@radix-ui/react-use-layout-effect", () => ({ useLayoutEffect }));
afterAll(async () => {
  await GlobalRegistrator.unregister();
});

/** Every `updateRuntime.mutate` payload, oldest first. */
const saves: Array<Record<string, unknown>> = [];
/** Every `setHarnessProvider.mutate` payload (the Devin path), oldest first. */
const harnessSwitches: Array<Record<string, unknown>> = [];
// Mocks of shared modules keep every export of the real module: in one `bun test`
// process the first file to register a specifier fixes its export names, and a
// later file importing another name fails to link.
// The real hook modules import the API client, which reads `@/lib/config`.
mock.module("@/lib/config", () => require("../../lib/config"));
let updateRuntimePending = false;
let deferRuntimeSaveSuccess = false;
const pendingRuntimeSuccessCallbacks: Array<() => void> = [];
mock.module("@/api/hooks/use-agents", () => ({
  ...require("../../api/hooks/use-agents"),
  useAgentRuntime: () => ({ data: runtimeMetadata, isError: runtimeError }),
  useUpdateAgentRuntime: () => ({
    mutate: (input: Record<string, unknown>, options?: { onSuccess?: () => void }) => {
      saves.push(input);
      if (deferRuntimeSaveSuccess) {
        if (options?.onSuccess) pendingRuntimeSuccessCallbacks.push(options.onSuccess);
      } else {
        options?.onSuccess?.();
      }
    },
    isPending: updateRuntimePending,
  }),
  useSetAgentHarnessProvider: () => ({
    mutate: (input: Record<string, unknown>) => {
      harnessSwitches.push(input);
    },
    isPending: false,
  }),
}));
let resolvedConfigs: Array<{ key: string; value: string }> = [];
let runtimeMetadata:
  | {
      claude: {
        transport: "cli" | "sdk" | null;
        effectiveTransport: "cli" | "sdk";
        inheritedTransport: "cli" | "sdk";
        bridgeEffective: boolean;
      };
    }
  | null
  | undefined;
let runtimeError = false;
let envPresence: Record<string, boolean> = {};
/** True while the credential lookup is still in flight. */
let envPresencePending = false;
mock.module("@/api/hooks/use-config-api", () => ({
  ...require("../../api/hooks/use-config-api"),
  useResolvedConfigs: () => ({ data: resolvedConfigs }),
}));
/** What `useModelProfiles` lists; empty hides the picker. */
let modelProfiles: ModelProfile[] = [];
/** `useModelProfileCheck` results by profile name. */
let modelProfileChecks: Record<string, ModelProfileCheckResult> = {};
mock.module("@/api/hooks/use-model-profiles", () => ({
  ...require("../../api/hooks/use-model-profiles"),
  useModelProfiles: ({ harness }: { harness?: string } = {}) => ({
    data: modelProfiles.filter((profile) => !harness || profile.harness === harness),
  }),
  useModelProfileCheck: (_agentId: string, profile: string | null | undefined) => ({
    data: profile ? modelProfileChecks[profile] : undefined,
    isLoading: false,
    isError: false,
  }),
}));
mock.module("@/api/hooks/use-feature-gate", () => ({
  useFeatureGate: (requiredVersion: string) => ({
    supported: true,
    currentVersion: "1.142.0",
    requiredVersion,
  }),
}));
let requestedEnvPresenceKeys: string[] = [];
mock.module("@/api/hooks/use-integrations-meta", () => ({
  useEnvPresence: (keys: string[]) => {
    requestedEnvPresenceKeys = keys;
    return { data: envPresence, isPending: envPresencePending };
  },
}));
// The real hook's contract with no live catalog: once the snapshot lands, a new
// snapshot-only catalog object (the cold-load tests replay that arrival).
const SNAPSHOT_ONLY = { source: "snapshot", updatedAt: null, providers: {} };
const snapshotLoadedNow = () => modelsSnapshot() !== null;
const useSnapshotLoaded = () =>
  useSyncExternalStore(subscribeModelsSnapshot, snapshotLoadedNow, snapshotLoadedNow);
mock.module("@/api/hooks/use-models-catalog", () => ({
  useModelsCatalog: () => {
    const snapshotLoaded = useSnapshotLoaded();
    return { data: snapshotLoaded ? SNAPSHOT_ONLY : undefined, snapshotLoaded };
  },
  useModelsSnapshot: useSnapshotLoaded,
}));
mock.module("@/api/types", () => require("../../api/types"));
mock.module("@/components/shared/harness-icon", () => require("./harness-icon"));
mock.module("@/components/shared/model-combobox", () => require("./model-combobox"));
mock.module("@/components/shared/model-effort-label", () => require("./model-effort-label"));
mock.module("@/components/shared/provider-icon", () => require("./provider-icon"));
mock.module("@/components/shared/reasoning-effort-icon", () => require("./reasoning-effort-icon"));
mock.module("@/components/ui/alert-callout", () => require("../ui/alert-callout"));
mock.module("@/components/ui/badge", () => require("../ui/badge"));
mock.module("@/components/ui/button", () => require("../ui/button"));
mock.module("@/components/ui/command", () => require("../ui/command"));
mock.module("@/components/ui/dialog", () => require("../ui/dialog"));
mock.module("@/components/ui/input", () => require("../ui/input"));
mock.module("@/components/ui/label", () => require("../ui/label"));
mock.module("@/components/ui/popover", () => require("../ui/popover"));
mock.module("@/components/ui/select", () => require("../ui/select"));
mock.module("@/components/ui/switch", () => require("../ui/switch"));
mock.module("@/components/ui/textarea", () => require("../ui/textarea"));
mock.module("@/components/ui/tooltip", () => require("../ui/tooltip"));
mock.module("@/lib/acp-target-catalog", () => require("../../lib/acp-target-catalog"));
mock.module("@/lib/agent-runtime-models", () => require("../../lib/agent-runtime-models"));
mock.module("@/lib/cost-format", () => require("../../lib/cost-format"));
mock.module("@/lib/model-vendor", () => require("../../lib/model-vendor"));
mock.module("@/lib/use-can", () => require("../../lib/use-can"));
mock.module("@/lib/utils", () => require("../../lib/utils"));

const { TooltipProvider } = await import("../ui/tooltip");
const { GrantsContext } = await import("../../lib/use-can");
const { AgentRuntimeSettings, configuredAcpInvocation } = await import("./agent-runtime-settings");
const { modelGroupsForHarness, pickDefaultModelForHarness } = await import(
  "../../lib/agent-runtime-models"
);

describe("AgentRuntimeSettings", () => {
  const acpAgent = {
    id: "agent-acp",
    name: "ACP worker",
    isLead: false,
    status: "idle",
    harnessProvider: "acp",
    createdAt: "2026-09-06T00:00:00.000Z",
    lastUpdatedAt: "2026-09-06T00:00:00.000Z",
  } satisfies Agent;

  beforeEach(() => {
    resolvedConfigs = [];
    runtimeMetadata = undefined;
    runtimeError = false;
    envPresence = {};
    saves.length = 0;
  });

  test("blocks Claude saves when runtime metadata is unavailable", () => {
    runtimeError = true;
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <AgentRuntimeSettings agent={{ ...acpAgent, harnessProvider: "claude" }} />
      </TooltipProvider>,
    );

    expect(html).toContain("Claude runtime settings are unavailable");
    expect(html).not.toContain("Claude transport");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>.*Save runtime/s);
  });

  test("normalizes a legacy inline command so saving keeps its arguments", () => {
    expect(configuredAcpInvocation([{ key: "ACP_COMMAND", value: "opencode acp" }])).toEqual({
      command: "opencode",
      args: ["acp"],
    });
  });
});

// --- Reasoning effort: the picker offers what the harness and model accept ---

const cliRuntime = {
  claude: {
    transport: null,
    effectiveTransport: "cli" as const,
    inheritedTransport: "cli" as const,
    bridgeEffective: false,
  },
};
const ALL_KEYS = {
  ANTHROPIC_API_KEY: true,
  OPENAI_API_KEY: true,
  OPENROUTER_API_KEY: true,
  DEEPSEEK_API_KEY: true,
};

/** A non-admin's grants; `undefined` mounts outside the provider (operator tab, admin). */
let viewerGrants: GrantsState | undefined;

async function mountSettings(harness: string, credStatus?: Agent["credStatus"]) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = async (nextHarness = harness, nextCredStatus = credStatus) => {
    await act(async () => {
      root.render(
        // The profile select links to Settings > Models.
        <MemoryRouter>
          <GrantsContext.Provider
            value={viewerGrants ?? { operatorTab: true, pending: false, grants: undefined }}
          >
            <TooltipProvider>
              <AgentRuntimeSettings
                agent={
                  {
                    id: "agent-1",
                    name: "Worker",
                    isLead: false,
                    status: "idle",
                    harnessProvider: nextHarness,
                    credStatus: nextCredStatus,
                    createdAt: "",
                    lastUpdatedAt: "",
                  } as Agent
                }
              />
            </TooltipProvider>
          </GrantsContext.Provider>
        </MemoryRouter>,
      );
    });
  };
  await render();
  return {
    container,
    rerender: render,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

/** The segments of the Reasoning effort control, by label. */
function effortSegments(container: HTMLElement): Record<string, HTMLButtonElement> {
  const label = [...container.querySelectorAll("label")].find(
    (l) => l.textContent === "Reasoning effort",
  );
  const buttons = [...(label?.parentElement?.querySelectorAll("button") ?? [])];
  return Object.fromEntries(buttons.map((b) => [b.textContent?.trim() ?? "", b]));
}

const enabled = (container: HTMLElement) =>
  Object.entries(effortSegments(container))
    .filter(([, button]) => !button.disabled)
    .map(([name]) => name);

const active = (container: HTMLElement) =>
  Object.entries(effortSegments(container))
    .filter(([, button]) => button.className.includes("bg-primary"))
    .map(([name]) => name);

async function click(element: Element | undefined | null) {
  if (!element) throw new Error("nothing to click");
  await act(async () => {
    (element as HTMLElement).click();
  });
  // Radix restores focus in a timer after closing a select. Finish that cleanup
  // before opening the next popover, or it can steal focus and dismiss it.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** Pick an option of a Radix select by the trigger's current text. */
async function pickSelect(container: HTMLElement, triggerText: string, optionText: string) {
  const trigger = [...container.querySelectorAll('button[role="combobox"]')].find((b) =>
    b.textContent?.includes(triggerText),
  );
  await click(trigger);
  await click(
    [...document.querySelectorAll('[role="option"]')].find((o) =>
      o.textContent?.includes(optionText),
    ),
  );
}

/** Pick a model in the model combobox (the trigger shows `current`). */
async function pickModel(container: HTMLElement, current: string, next: string) {
  const trigger = [...container.querySelectorAll("button[aria-expanded]")].find((b) =>
    b.textContent?.includes(current),
  );
  await click(trigger);
  await click(
    [...document.querySelectorAll("[cmdk-item]")].find((item) => item.textContent?.includes(next)),
  );
}

async function save(container: HTMLElement) {
  await click(
    [...container.querySelectorAll("button")].find((b) => b.textContent === "Save runtime"),
  );
}

describe("AgentRuntimeSettings Devin harness", () => {
  beforeEach(() => {
    resolvedConfigs = [];
    runtimeMetadata = cliRuntime;
    runtimeError = false;
    envPresence = ALL_KEYS;
    saves.length = 0;
    harnessSwitches.length = 0;
    document.body.innerHTML = "";
  });

  test("switching a worker to Devin saves through the harness-provider path only", async () => {
    const view = await mountSettings("claude");
    await pickSelect(view.container, "Claude", "Devin");
    expect(view.container.textContent).toContain("Devin runs in Cognition");
    expect(view.container.textContent).not.toContain("Reasoning effort");
    expect(view.container.textContent).not.toContain("requires a missing provider key");
    expect(view.container.textContent).not.toContain("per 1M tokens");
    await save(view.container);
    expect(harnessSwitches).toEqual([{ id: "agent-1", harnessProvider: "devin" }]);
    expect(saves).toEqual([]);
    await view.unmount();
  });

  test("switching a Devin agent back to a local harness uses the runtime editor", async () => {
    const view = await mountSettings("devin");
    await pickSelect(view.container, "Devin", "Codex");
    await save(view.container);
    expect(harnessSwitches).toEqual([]);
    expect(saves).toHaveLength(1);
    expect(saves[0]?.harnessProvider).toBe("codex");
    await view.unmount();
  });
});

describe("AgentRuntimeSettings on a cold load of the models.dev snapshot", () => {
  beforeEach(() => {
    resolvedConfigs = [];
    runtimeMetadata = cliRuntime;
    runtimeError = false;
    envPresence = ALL_KEYS;
    saves.length = 0;
    document.body.innerHTML = "";
    resetModelsSnapshotForTests();
  });
  afterEach(async () => {
    await loadModelsSnapshot();
  });

  const snapshotLands = () =>
    act(async () => {
      await loadModelsSnapshot();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

  test("a default picked before the credentials landed is picked again", async () => {
    envPresence = {};
    envPresencePending = true;
    const view = await mountSettings("grok");
    await snapshotLands();
    expect(view.container.textContent).toContain("requires a missing provider key");
    envPresence = { GROK_BUILD_API_KEY: true };
    envPresencePending = false;
    await view.rerender();
    expect(view.container.textContent).not.toContain("requires a missing provider key");
    await save(view.container);
    expect(saves.at(-1)?.model).toBe("grok-4.7");
    await view.unmount();
  });

  test("an edit made before the snapshot landed stays, and the default model is picked again", async () => {
    const view = await mountSettings("claude");
    await pickSelect(view.container, "Claude", "Codex");
    await snapshotLands();
    await save(view.container);
    expect(saves.at(-1)?.harnessProvider).toBe("codex");
    const groups = modelGroupsForHarness("codex", [], ALL_KEYS, null, {});
    expect(saves.at(-1)?.model).toBe(pickDefaultModelForHarness("codex", groups, {}));
    expect(saves.at(-1)?.allowCustomModel).toBe(false);
    await view.unmount();
  });
});

describe("AgentRuntimeSettings reasoning effort", () => {
  beforeEach(() => {
    resolvedConfigs = [];
    runtimeMetadata = cliRuntime;
    runtimeError = false;
    envPresence = ALL_KEYS;
    saves.length = 0;
    document.body.innerHTML = "";
  });

  test("saves a model the catalog lists without the custom flag, and one it lacks with it", async () => {
    resolvedConfigs = [{ key: "MODEL_OVERRIDE", value: "claude-opus-5-5" }];
    const listed = await mountSettings("claude");
    await save(listed.container);
    expect(saves.at(-1)).toMatchObject({ model: "claude-opus-5-5", allowCustomModel: false });
    await listed.unmount();

    resolvedConfigs = [{ key: "MODEL_OVERRIDE", value: "my-custom-model" }];
    const custom = await mountSettings("claude");
    await save(custom.container);
    expect(saves.at(-1)).toMatchObject({ model: "my-custom-model", allowCustomModel: true });
    await custom.unmount();
  });

  test("a stored effort the model cannot take is neither shown nor saved", async () => {
    resolvedConfigs = [
      { key: "MODEL_OVERRIDE", value: "claude-haiku-4-5" },
      { key: "REASONING_EFFORT_OVERRIDE", value: "xhigh" },
    ];
    const view = await mountSettings("claude");
    expect(active(view.container)).toEqual(["Auto"]);
    await save(view.container);
    expect(saves.at(-1)).toMatchObject({ harnessProvider: "claude", reasoningEffort: null });
    await view.unmount();
  });

  test("switching the harness resets an effort the new harness cannot take", async () => {
    resolvedConfigs = [
      { key: "MODEL_OVERRIDE", value: "claude-opus-5-5" },
      { key: "REASONING_EFFORT_OVERRIDE", value: "xhigh" },
    ];
    const view = await mountSettings("claude");
    expect(active(view.container)).toEqual(["X-High"]);
    await pickSelect(view.container, "Claude", "Pi-Mono");
    expect(view.container.textContent).toContain(
      "Pi model options appear after the worker reports its catalog.",
    );
    expect(active(view.container)).toEqual(["Auto"]);
    expect(enabled(view.container)).not.toContain("X-High");
    await save(view.container);
    expect(saves.at(-1)).toMatchObject({
      harnessProvider: "pi",
      model: null,
      reasoningEffort: null,
    });
    await view.unmount();
  });

  test.each([
    ["claude", "Claude Opus 5.5", "claude-opus-5-5"],
  ])("%s keeps its own model options when the agent has a Pi catalog", async (harness, label, model) => {
    resolvedConfigs = [{ key: "MODEL_OVERRIDE", value: model }];
    const view = await mountSettings(harness, {
      ready: true,
      missing: [],
      reportedAt: 1,
      piModelIds: ["openrouter/google/gemini-3-flash-preview"],
    });
    try {
      await pickModel(view.container, label, model);
      await save(view.container);
      expect(saves.at(-1)).toMatchObject({ harnessProvider: harness, model });
    } finally {
      await view.unmount();
    }
  });

  test("switching the model resets an effort the new model cannot take", async () => {
    resolvedConfigs = [
      { key: "MODEL_OVERRIDE", value: "claude-opus-5-5" },
      { key: "REASONING_EFFORT_OVERRIDE", value: "xhigh" },
    ];
    const view = await mountSettings("claude");
    expect(active(view.container)).toEqual(["X-High"]);
    await pickModel(view.container, "Claude Opus 5.5", "Claude Haiku 4.5");
    expect(active(view.container)).toEqual(["Auto"]);
    expect(enabled(view.container)).toEqual(["Auto", "Off", "Low", "Medium", "High"]);
    await save(view.container);
    expect(saves.at(-1)).toMatchObject({ model: "claude-haiku-4-5", reasoningEffort: null });
    await view.unmount();
  });
});

// --- Model profile picker: a profile sets the model and effort ---

function modelProfileRow(
  name: string,
  model: string,
  effort: ModelProfile["effort"],
): ModelProfile {
  return {
    id: `profile-${name}`,
    name,
    harness: "claude",
    model,
    effort,
    allowCustomModel: false,
    description: null,
    seededFrom: null,
    credentials: null,
    createdAt: "",
    lastUpdatedAt: "",
  };
}

describe("AgentRuntimeSettings model profile", () => {
  beforeEach(() => {
    resolvedConfigs = [{ key: "MODEL_OVERRIDE", value: "claude-haiku-4-5" }];
    runtimeMetadata = cliRuntime;
    runtimeError = false;
    envPresence = ALL_KEYS;
    saves.length = 0;
    document.body.innerHTML = "";
    modelProfiles = [
      modelProfileRow("claude-smart", "claude-opus-5-5", "high"),
      modelProfileRow("claude-broken", "claude-opus-5-5", null),
    ];
    modelProfileChecks = {
      "claude-smart": {
        agentId: "agent-1",
        ok: true,
        profiles: [
          {
            name: "claude-smart",
            ok: true,
            checks: [
              { check: "harness", state: "pass" },
              { check: "model", state: "pass" },
              {
                check: "harness-credentials",
                state: "unverified",
                detail: "the agent has not reported credentials yet",
              },
            ],
          },
        ],
      },
      "claude-broken": {
        agentId: "agent-1",
        ok: false,
        profiles: [
          {
            name: "claude-broken",
            ok: false,
            checks: [
              { check: "harness", state: "pass" },
              {
                check: "harness-credentials",
                state: "fail",
                detail: "ANTHROPIC_API_KEY is missing",
              },
            ],
          },
        ],
      },
    };
  });
  afterAll(() => {
    modelProfiles = [];
    modelProfileChecks = {};
  });

  test("Manage profiles links to Settings > Models for an admin only", async () => {
    const manageLink = (container: HTMLElement) =>
      [...container.querySelectorAll("a")].find((a) => a.textContent === "Manage profiles");
    const admin = await mountSettings("claude");
    expect(manageLink(admin.container)?.getAttribute("href")).toBe("/settings/models");
    await admin.unmount();
    // The route is admin-only: a non-admin would be sent to Appearance.
    viewerGrants = {
      operatorTab: false,
      pending: false,
      grants: { grantsAll: false, verbs: ["agents:update"], roles: ["requester"] },
    };
    try {
      const viewer = await mountSettings("claude");
      expect(viewer.container.textContent).toContain("Model profile");
      expect(manageLink(viewer.container)).toBeUndefined();
      await viewer.unmount();
    } finally {
      viewerGrants = undefined;
    }
  });

  test("save sends the profile with no model, custom flag or effort", async () => {
    const view = await mountSettings("claude");
    await pickSelect(view.container, "None (set model below)", "claude-smart");
    await save(view.container);
    expect(saves).toHaveLength(1);
    expect(saves[0]).toMatchObject({
      id: "agent-1",
      harnessProvider: "claude",
      profile: "claude-smart",
    });
    expect(saves[0]).not.toHaveProperty("model");
    expect(saves[0]).not.toHaveProperty("allowCustomModel");
    expect(saves[0]).not.toHaveProperty("reasoningEffort");
    await view.unmount();
  });

  test("None on an agent with a saved profile sends the model, which clears it", async () => {
    resolvedConfigs = [
      { key: "MODEL_OVERRIDE", value: "claude-haiku-4-5" },
      { key: "MODEL_PROFILE", value: "claude-smart" },
    ];
    const view = await mountSettings("claude");
    await pickSelect(view.container, "claude-smart", "None (set model below)");
    await save(view.container);
    expect(saves.at(-1)).toMatchObject({ harnessProvider: "claude", model: "claude-haiku-4-5" });
    expect(saves.at(-1)).not.toHaveProperty("profile");
    await view.unmount();
  });

  test("a harness switch drops a profile that runs on the old harness", async () => {
    const view = await mountSettings("claude");
    await pickSelect(view.container, "None (set model below)", "claude-smart");
    await pickSelect(view.container, "Claude", "Codex");
    await save(view.container);
    expect(saves.at(-1)?.harnessProvider).toBe("codex");
    expect(saves.at(-1)).not.toHaveProperty("profile");
    expect(saves.at(-1)).toHaveProperty("model");
    await view.unmount();
  });
});

describe("AgentRuntimeSettings Claude harness and transport merge", () => {
  beforeEach(() => {
    resolvedConfigs = [{ key: "MODEL_OVERRIDE", value: "claude-opus-5-5" }];
    runtimeMetadata = cliRuntime;
    runtimeError = false;
    updateRuntimePending = false;
    deferRuntimeSaveSuccess = false;
    pendingRuntimeSuccessCallbacks.length = 0;
    envPresence = ALL_KEYS;
    saves.length = 0;
    document.body.innerHTML = "";
    modelProfiles = [modelProfileRow("claude-smart", "claude-opus-5-5", "high")];
    modelProfileChecks = {};
  });
  afterAll(() => {
    updateRuntimePending = false;
    deferRuntimeSaveSuccess = false;
    pendingRuntimeSuccessCallbacks.length = 0;
    modelProfiles = [];
    modelProfileChecks = {};
  });

  function harnessTrigger(container: HTMLElement): HTMLButtonElement | null {
    return container.querySelector<HTMLButtonElement>('button[aria-label="Harness"]');
  }

  function saveButton(container: HTMLElement): HTMLButtonElement | undefined {
    return [...container.querySelectorAll("button")].find((b) => b.textContent === "Save runtime");
  }

  function useDefaultButton(container: HTMLElement): HTMLButtonElement | undefined {
    return [...container.querySelectorAll("button")].find((b) => b.textContent === "Use default");
  }

  test("shows effective Claude CLI or SDK directly in Harness and removes the Transport field", async () => {
    const cliView = await mountSettings("claude");
    expect(harnessTrigger(cliView.container)?.textContent).toContain("Claude CLI");
    expect(cliView.container.textContent).toContain("Inherited");
    expect(useDefaultButton(cliView.container)).toBeUndefined();
    expect(cliView.container.querySelector('[aria-label="Claude transport"]')).toBeNull();
    expect(
      [...cliView.container.querySelectorAll("label")].map((l) => l.textContent),
    ).not.toContain("Transport");
    await cliView.unmount();

    runtimeMetadata = {
      claude: {
        transport: "sdk",
        effectiveTransport: "sdk",
        inheritedTransport: "cli",
        bridgeEffective: false,
      },
    };
    const sdkView = await mountSettings("claude");
    expect(harnessTrigger(sdkView.container)?.textContent).toContain("Claude SDK");
    expect(sdkView.container.textContent).not.toContain("Inherited");
    expect(useDefaultButton(sdkView.container)).toBeDefined();
    await sdkView.unmount();
  });

  test("picking Claude CLI while inheriting CLI explicitly pins claude.transport to cli", async () => {
    const view = await mountSettings("claude");
    expect(view.container.textContent).toContain("Inherited");
    await pickSelect(view.container, "Claude CLI", "Claude CLI");
    expect(view.container.textContent).not.toContain("Inherited");
    expect(useDefaultButton(view.container)).toBeDefined();
    await save(view.container);
    expect(saves).toHaveLength(1);
    expect(saves[0]).toMatchObject({
      harnessProvider: "claude",
      claude: { transport: "cli" },
    });
    await view.unmount();
  });

  test("Use default clears a pinned Claude override by sending claude.transport null", async () => {
    runtimeMetadata = {
      claude: {
        transport: "sdk",
        effectiveTransport: "sdk",
        inheritedTransport: "cli",
        bridgeEffective: false,
      },
    };
    const view = await mountSettings("claude");
    expect(harnessTrigger(view.container)?.textContent).toContain("Claude SDK");
    await click(useDefaultButton(view.container));
    expect(harnessTrigger(view.container)?.textContent).toContain("Claude CLI");
    expect(view.container.textContent).toContain("Inherited");
    await save(view.container);
    expect(saves).toHaveLength(1);
    expect(saves[0]).toMatchObject({
      harnessProvider: "claude",
      claude: { transport: null },
    });
    await view.unmount();

    // Clearing a CLI override when Bridge is active and the inherited default is SDK flags the conflict.
    saves.length = 0;
    runtimeMetadata = {
      claude: {
        transport: "cli",
        effectiveTransport: "cli",
        inheritedTransport: "sdk",
        bridgeEffective: true,
      },
    };
    const bridgeView = await mountSettings("claude");
    expect(saveButton(bridgeView.container)?.disabled).toBe(false);
    await click(useDefaultButton(bridgeView.container));
    expect(harnessTrigger(bridgeView.container)?.textContent).toContain("Claude SDK");
    expect(bridgeView.container.textContent).toContain(
      "Claude SDK conflicts with the Claude Bridge configuration",
    );
    expect(saveButton(bridgeView.container)?.disabled).toBe(true);
    await bridgeView.unmount();
  });

  test("preserves an unsaved transport pin across runtime refetches and clears dirty state on save", async () => {
    const view = await mountSettings("claude");
    await pickSelect(view.container, "Claude CLI", "Claude SDK");

    // Swarm default flips to SDK before Save: the explicit pin must survive the refetch.
    runtimeMetadata = {
      claude: {
        transport: null,
        effectiveTransport: "sdk",
        inheritedTransport: "sdk",
        bridgeEffective: false,
      },
    };
    await view.rerender();
    expect(view.container.textContent).not.toContain("Inherited");
    expect(useDefaultButton(view.container)).toBeDefined();

    await save(view.container);
    expect(saves).toHaveLength(1);
    expect(saves[0]).toMatchObject({
      harnessProvider: "claude",
      claude: { transport: "sdk" },
    });

    // Before the runtime query refreshes, a follow-up model-only save must keep showing SDK
    // and omit `claude` instead of resending the transport override.
    expect(harnessTrigger(view.container)?.textContent).toContain("Claude SDK");
    expect(useDefaultButton(view.container)).toBeDefined();
    await pickModel(view.container, "Claude Opus 5.5", "Claude Haiku 4.5");
    await save(view.container);
    expect(saves).toHaveLength(2);
    expect(saves[1]).toMatchObject({
      harnessProvider: "claude",
      model: "claude-haiku-4-5",
    });
    expect(saves[1]).not.toHaveProperty("claude");
    await view.unmount();
  });

  test("disables Use default while a runtime save is in flight and lets reset run after completion", async () => {
    deferRuntimeSaveSuccess = true;
    const view = await mountSettings("claude");
    await pickSelect(view.container, "Claude CLI", "Claude SDK");
    await save(view.container);
    expect(saves).toHaveLength(1);
    expect(saves[0]).toMatchObject({ harnessProvider: "claude", claude: { transport: "sdk" } });

    // While the PATCH is in flight, Use default is disabled so it cannot silently drop the pin.
    updateRuntimePending = true;
    await view.rerender();
    expect(useDefaultButton(view.container)?.disabled).toBe(true);
    await click(useDefaultButton(view.container));

    // Resolve the in-flight PATCH, then click Use default and save again: sends transport null.
    updateRuntimePending = false;
    deferRuntimeSaveSuccess = false;
    await act(async () => {
      for (const fn of pendingRuntimeSuccessCallbacks.splice(0)) fn();
    });
    await view.rerender();
    expect(useDefaultButton(view.container)?.disabled).toBe(false);
    await click(useDefaultButton(view.container));
    await save(view.container);
    expect(saves).toHaveLength(2);
    expect(saves[1]).toMatchObject({ harnessProvider: "claude", claude: { transport: null } });
    await view.unmount();
  });

  test("editing Model without changing Harness omits claude so inherited transport stays unpinned", async () => {
    const view = await mountSettings("claude");
    await pickModel(view.container, "Claude Opus 5.5", "Claude Haiku 4.5");
    await save(view.container);
    expect(saves).toHaveLength(1);
    expect(saves[0]).toMatchObject({
      harnessProvider: "claude",
      model: "claude-haiku-4-5",
    });
    expect(saves[0]).not.toHaveProperty("claude");
    await view.unmount();
  });

  test("selecting Claude SDK or Claude CLI sends harnessProvider and claude.transport atomically", async () => {
    resolvedConfigs = [{ key: "MODEL_OVERRIDE", value: "my-custom-claude" }];
    const view = await mountSettings("claude");
    await pickSelect(view.container, "Claude CLI", "Claude SDK");
    expect(harnessTrigger(view.container)?.textContent).toContain("Claude SDK");
    expect(view.container.textContent).not.toContain("Inherited");
    await save(view.container);
    expect(saves.at(-1)).toMatchObject({
      harnessProvider: "claude",
      model: "my-custom-claude",
      allowCustomModel: true,
      claude: { transport: "sdk" },
    });
    await view.unmount();

    const codexView = await mountSettings("codex");
    await pickSelect(codexView.container, "Codex", "Claude CLI");
    await save(codexView.container);
    expect(saves.at(-1)).toMatchObject({
      harnessProvider: "claude",
      claude: { transport: "cli" },
    });
    await codexView.unmount();
  });

  test("disables Claude SDK when Bridge is active and lets a conflicting agent switch to Claude CLI", async () => {
    runtimeMetadata = {
      claude: {
        transport: null,
        effectiveTransport: "sdk",
        inheritedTransport: "sdk",
        bridgeEffective: true,
      },
    };
    const view = await mountSettings("claude");
    expect(harnessTrigger(view.container)?.textContent).toContain("Claude SDK");
    expect(harnessTrigger(view.container)?.getAttribute("aria-invalid")).toBe("true");
    expect(view.container.textContent).toContain(
      "Claude SDK conflicts with the Claude Bridge configuration",
    );
    expect(saveButton(view.container)?.disabled).toBe(true);

    await click(harnessTrigger(view.container));
    const sdkOption = [...document.querySelectorAll('[role="option"]')].find((o) =>
      o.textContent?.includes("Claude SDK"),
    );
    expect(sdkOption?.getAttribute("data-disabled")).not.toBeNull();

    const cliOption = [...document.querySelectorAll('[role="option"]')].find((o) =>
      o.textContent?.includes("Claude CLI"),
    );
    await click(cliOption);

    expect(harnessTrigger(view.container)?.textContent).toContain("Claude CLI");
    expect(view.container.textContent).not.toContain(
      "Claude SDK conflicts with the Claude Bridge configuration",
    );
    expect(saveButton(view.container)?.disabled).toBe(false);

    await save(view.container);
    expect(saves.at(-1)).toMatchObject({
      harnessProvider: "claude",
      claude: { transport: "cli" },
    });
    await view.unmount();
  });

  test("falls back to plain Claude on older APIs where runtime metadata returns null", async () => {
    runtimeMetadata = null;
    const view = await mountSettings("claude");
    expect(harnessTrigger(view.container)?.textContent).toContain("Claude");
    expect(harnessTrigger(view.container)?.textContent).not.toContain("Claude CLI");
    expect(harnessTrigger(view.container)?.textContent).not.toContain("Claude SDK");
    expect(view.container.textContent).toContain("Claude transport selection requires a newer API");
    expect(saveButton(view.container)?.disabled).toBe(false);

    await save(view.container);
    expect(saves.at(-1)).toMatchObject({ harnessProvider: "claude" });
    expect(saves.at(-1)).not.toHaveProperty("claude");
    await view.unmount();
  });

  test("requests Claude gateway env presence keys", async () => {
    requestedEnvPresenceKeys = [];
    const view = await mountSettings("claude");
    expect(requestedEnvPresenceKeys).toContain("ANTHROPIC_BASE_URL");
    expect(requestedEnvPresenceKeys).toContain("ANTHROPIC_AUTH_TOKEN");
    await view.unmount();
  });
});
