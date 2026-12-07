import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, type ReactNode } from "react";
import type { FleetBenchmarkResponse, InboxItemState } from "@/api/types";

GlobalRegistrator.register();
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");

let benchmark: FleetBenchmarkResponse | undefined;
/** The benchmark query's last fetch failed (react-query keeps the old data). */
let benchmarkError = false;
let apiUrl = "https://fleet.example";
let statusLoaded = true;
let inbox: InboxItemState[] = [];
let workflowRunsCompleted = 0;
let telemetryEnabled = true;
let cardDismissed = false;
let tracked: Array<{ event: string; properties: unknown }> = [];
let inviteCalls: string[] = [];
let enabled: string[] = [];

const Box = ({ children }: { children?: ReactNode }) => <div>{children}</div>;

// The root runner maps "@/" to the API's src/, so point the aliases at the real files.
const fleetLib = await import("../../lib/fleet-benchmark");
mock.module("@/lib/fleet-benchmark", () => fleetLib);
mock.module("@/lib/use-can", () => require("../../lib/use-can"));
mock.module("@/lib/utils", () => require("../../lib/utils"));
mock.module("@/hooks/use-dismissible-card-key", () =>
  require("../../hooks/use-dismissible-card-key"),
);
mock.module("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: async () => {} }),
}));
mock.module("@/api/hooks/use-fleet-benchmark", () => ({
  useFleetBenchmark: () => ({
    data: benchmark,
    isError: benchmarkError,
    isFetching: false,
    refetch: async () => {},
  }),
}));
mock.module("@/api/hooks/use-inbox-state", () => ({
  useInboxState: () => ({ data: inbox, isSuccess: true }),
}));
mock.module("@/api/hooks/use-org-profile", () => ({
  useEnableTelemetry: () => ({
    isPending: false,
    mutate: (via: string) => enabled.push(via),
  }),
}));
mock.module("@/api/hooks/use-ui-telemetry", () => ({
  isUiTelemetryEnabled: (status: { telemetry?: { enabled?: boolean } } | undefined) =>
    status !== undefined && status.telemetry?.enabled !== false,
  useUiTelemetry: () => (input: { event: string; properties: unknown }) => tracked.push(input),
}));
mock.module("@/app/status-context", () => ({
  useStatusContext: () => ({
    data: statusLoaded
      ? {
          instance: { workflow_runs_completed: workflowRunsCompleted },
          telemetry: { enabled: telemetryEnabled },
        }
      : undefined,
  }),
}));
mock.module("@/contexts/current-user-context", () => ({
  useCurrentUser: () => ({ userId: "u1", user: {} }),
}));
mock.module("@/hooks/use-config", () => ({
  useConfig: () => ({ config: { apiUrl } }),
}));
mock.module("@/hooks/use-dismissible-card", () => ({
  useDismissibleCard: () => ({ dismissed: cardDismissed, dismiss: () => {}, restore: () => {} }),
}));
mock.module("@/components/shared/fade-in", () => ({ FadeIn: Box }));
mock.module("@/components/shared/animated-reveal", () => ({
  AnimatedReveal: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? children : null,
}));
mock.module("@/components/shared/border-beam", () => ({ BorderBeam: () => null }));
mock.module("@/components/shared/status-icon", () => ({ StatusLine: Box }));
mock.module("./fleet-benchmark-forms", () => ({
  FleetUnlockFlow: () => <p>unlock flow</p>,
  FleetReportForm: () => <p>report form</p>,
}));
mock.module("@/hooks/use-slack-connect-invite", () => ({
  SLACK_CONNECT_INVITE_KEY: "slack_connect_invite",
  useSlackConnectInvite: () => ({
    submit: (email: string) => inviteCalls.push(`submit:${email}`),
    dismiss: () => inviteCalls.push("dismiss"),
  }),
}));
mock.module("@/components/ui/button", () => ({
  Button: ({
    children,
    onClick,
    type,
  }: {
    children: ReactNode;
    onClick?: () => void;
    type?: "button" | "submit";
  }) => (
    <button type={type === "submit" ? "submit" : "button"} onClick={onClick}>
      {children}
    </button>
  ),
}));
mock.module("@/components/ui/input", () => ({ Input: () => <input /> }));

const { FleetBenchmarkCard } = await import("./fleet-benchmark-card");
const { GrantsContext } = await import("../../lib/use-can");
type GrantsState = import("../../lib/use-can").GrantsState;
/** An operator tab: every check passes. */
const OPERATOR_TAB: GrantsState = {
  operatorTab: true,
  pending: false,
  grants: undefined,
  fresh: true,
};
/** A user-token tab whose role cannot write config. */
const NO_CONFIG_WRITE: GrantsState = {
  operatorTab: false,
  pending: false,
  fresh: true,
  grants: { grantsAll: false, roles: ["viewer"], verbs: [] },
};
let grants = OPERATOR_TAB;

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

beforeEach(() => {
  benchmark = undefined;
  benchmarkError = false;
  apiUrl = "https://fleet.example";
  statusLoaded = true;
  inbox = [];
  workflowRunsCompleted = 0;
  cardDismissed = false;
  telemetryEnabled = true;
  grants = OPERATOR_TAB;
  tracked = [];
  inviteCalls = [];
  enabled = [];
  localStorage.clear();
});

async function render(): Promise<{
  text: () => string;
  buttons: string[];
  click: (label: string) => Promise<void>;
  rerender: () => Promise<void>;
  cleanup: () => Promise<void>;
}> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const view = () => (
    <GrantsContext.Provider value={grants}>
      <FleetBenchmarkCard />
    </GrantsContext.Provider>
  );
  await act(async () => root.render(view()));
  return {
    text: () => container.textContent ?? "",
    buttons: [...container.querySelectorAll("button")].map((b) => b.textContent ?? ""),
    click: async (label) => {
      const button = [...container.querySelectorAll("button")].find((b) => b.textContent === label);
      await act(async () => button?.click());
    },
    rerender: async () => {
      await act(async () => root.render(view()));
    },
    cleanup: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

const READY: FleetBenchmarkResponse = {
  state: "ready",
  level: "basic",
  peerGroup: null,
  local: { tasksPerWeek: 14, taskSuccessRate: 0.95, finishedTasks: 60, agents: 3, bucket: "2-5" },
  minFinishedTasks: 10,
  generatedAt: "2026-10-11T23:00:00Z",
  comparisons: [
    { key: "tasksPerWeek", value: 14, p50: 101, band: "bottom_25", peers: "2-5", installs: 45 },
    {
      key: "taskSuccessRate",
      value: 0.95,
      p50: 0.911,
      band: "above_median",
      peers: "all",
      installs: 94,
    },
  ],
};

const OFF: FleetBenchmarkResponse = { ...READY, state: "telemetry_off", comparisons: [] };

test("basic level for a non-admin: no unlock button, a pointer to an admin", async () => {
  benchmark = READY;
  grants = NO_CONFIG_WRITE;
  const view = await render();
  expect(view.buttons).not.toContain("Compare with teams like yours");
  expect(view.text()).toContain("An admin can unlock these");
  await view.cleanup();
});

test("telemetry off for a non-admin: what it unlocks, no button", async () => {
  benchmark = OFF;
  telemetryEnabled = false;
  grants = NO_CONFIG_WRITE;
  const view = await render();
  expect(view.text()).toContain("An admin can turn it on in Settings.");
  expect(view.buttons).not.toContain("Turn on telemetry");
  await view.cleanup();
});
