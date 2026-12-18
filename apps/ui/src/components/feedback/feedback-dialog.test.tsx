import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, type ReactNode, useEffect, useState } from "react";
import type { FeedbackInput } from "@/api/types";

GlobalRegistrator.register();
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, __APP_VERSION__: "test" });
const { createRoot } = await import("react-dom/client");

let telemetry = true;
/** Outcomes for the next requests, in order; empty means success. */
let outcomes: Array<"error" | "defer" | "defer-error"> = [];
let deferred: Array<() => void> = [];
const posted: FeedbackInput[] = [];
const events: Array<{ event: string; properties: Record<string, unknown> }> = [];
/** What the stub QuestionFlow submits. */
let flowValues: Record<string, unknown> = {};
let storedTeamSize: string | null = null;
/** The person's Title, which grants nothing. */
let title: string | undefined;
const saves: Array<{ patch: Record<string, unknown>; surface: string }> = [];
const Box = ({ children }: { children?: ReactNode }) => <div>{children}</div>;

mock.module("sonner", () => ({ toast: { success: () => {}, error: () => {} } }));
mock.module("@/api/hooks/use-config-api", () => ({
  useConfigs: () => ({
    data: [
      { key: "telemetry_installation_id", value: "install_0123456789abcdef" },
      { key: "telemetry_installed_at", value: "2026-01-01T00:00:00.000Z" },
    ],
  }),
}));
mock.module("@/api/hooks/use-feedback", () => ({
  useSubmitFeedback: () => ({
    isPending: false,
    mutate: (input: FeedbackInput, opts?: { onSuccess?: () => void; onError?: () => void }) => {
      posted.push(input);
      const outcome = outcomes.shift();
      if (outcome === "error") opts?.onError?.();
      else if (outcome === "defer") deferred.push(() => opts?.onSuccess?.());
      else opts?.onSuccess?.();
    },
    mutateAsync: async (input: FeedbackInput) => {
      posted.push(input);
      const outcome = outcomes.shift();
      if (outcome === "error") throw new Error("proxy down");
      if (outcome === "defer") await new Promise<void>((resolve) => deferred.push(resolve));
      if (outcome === "defer-error") {
        await new Promise<void>((_, reject) =>
          deferred.push(() => reject(new Error("proxy down"))),
        );
      }
    },
  }),
}));
mock.module("@/api/hooks/use-company-profile", () => ({
  useCompanyProfile: () => ({
    useCase: null,
    teamSize: storedTeamSize,
    acquisitionSource: null,
    save: async (patch: Record<string, unknown>, surface: string) => {
      saves.push({ patch, surface });
      return Object.keys(patch).map((key) => (key === "useCase" ? "use_case" : "team_size"));
    },
  }),
}));
mock.module("@/api/hooks/use-status", () => ({ useStatus: () => ({ data: undefined }) }));
mock.module("@/lib/acquisition-feedback", () => require("../../lib/acquisition-feedback"));
mock.module("@/lib/uuid", () => require("../../lib/uuid"));
mock.module("@/api/hooks/use-acquisition-feedback", () =>
  require("../../api/hooks/use-acquisition-feedback"),
);
// The shared flow is tested on its own: this stub lists the cards, reports `flowValues` as the answers and submits them.
mock.module("@/components/shared/question-flow", () => ({
  QuestionFlow: ({
    questions,
    footer,
    done,
    onSubmit,
    onChange,
  }: {
    questions: Array<{ id: string; label: string }>;
    footer?: ReactNode;
    done?: (values: Record<string, unknown>) => ReactNode;
    onSubmit: (values: Record<string, unknown>) => Promise<void>;
    onChange?: (values: Record<string, unknown>) => void;
  }) => {
    const [sent, setSent] = useState(false);
    const [error, setError] = useState<string | null>(null);
    // biome-ignore lint/correctness/useExhaustiveDependencies: report the answers once, like a pick
    useEffect(() => onChange?.(flowValues), []);
    if (sent) return <div>{done?.(flowValues)}</div>;
    return (
      <div>
        {questions.map((question) => (
          <p key={question.id} data-question={question.id}>
            {question.label}
          </p>
        ))}
        {footer}
        {error ? <p role="alert">{error}</p> : null}
        <button
          type="button"
          onClick={() =>
            onSubmit(flowValues).then(
              () => setSent(true),
              (reason: Error) => setError(reason.message),
            )
          }
        >
          Submit
        </button>
      </div>
    );
  },
}));
mock.module("@/components/shared/setup-chip", () => ({ SetupChip: Box }));
mock.module("@/components/shared/animated-reveal", () => ({
  AnimatedReveal: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? children : null,
}));
mock.module("@/components/shared/border-beam", () => ({ BorderBeam: () => null }));
mock.module("@/components/shared/status-icon", () => ({ StatusLine: Box }));
mock.module("@/lib/company-profile", () => require("../../lib/company-profile"));
mock.module("@/api/hooks/use-ui-telemetry", () => ({
  isUiTelemetryEnabled: () => telemetry,
  useUiTelemetry: () => (input: { event: string; properties: Record<string, unknown> }) =>
    events.push(input),
}));
mock.module("@/app/status-context", () => ({
  useStatusContext: () => ({
    data: {
      identity: { is_cloud: false, name: "Acme" },
      telemetry: { enabled: telemetry },
      instance: {
        first_seen_at: "2026-01-01T00:00:00.000Z",
        tasks_completed: 0,
        tasks_failed: 0,
        workflow_runs_completed: 1,
      },
    },
  }),
}));
mock.module("@/contexts/current-user-context", () => ({
  useCurrentUser: () => ({
    state: "ready",
    userId: "admin",
    user: { name: "Dana Kim", email: "dana@acme.com", title, role: title },
  }),
}));
mock.module("@/hooks/use-config", () => ({
  useConfig: () => ({ config: { apiUrl: "https://card.example" } }),
}));
mock.module("@/hooks/use-other-dialog-open", () => ({
  promptShownThisLoad: () => false,
  useOtherDialogOpen: () => false,
}));
mock.module("@/lib/feedback-popup", () => require("../../lib/feedback-popup"));
mock.module("@/lib/utils", () => require("../../lib/utils"));
mock.module("@/lib/use-can", () => require("../../lib/use-can"));
mock.module("@/components/ui/label", () => ({ Label: Box }));
mock.module("@/components/ui/input", () => ({
  Input: ({ id, value }: { id?: string; value?: string }) => <input id={id} defaultValue={value} />,
}));
mock.module("@/components/ui/button", () => ({
  Button: ({
    children,
    onClick,
    type,
    disabled,
    asChild,
  }: {
    children: ReactNode;
    onClick?: () => void;
    type?: "button" | "submit";
    disabled?: boolean;
    asChild?: boolean;
  }) =>
    asChild ? (
      children
    ) : (
      <button type={type === "submit" ? "submit" : "button"} disabled={disabled} onClick={onClick}>
        {children}
      </button>
    ),
}));

const { FeedbackDialog } = await import("./feedback-dialog");
const { GrantsContext } = await import("../../lib/use-can");
type GrantsState = import("../../lib/use-can").GrantsState;
const OPERATOR_TAB: GrantsState = {
  operatorTab: true,
  pending: false,
  grants: undefined,
  fresh: true,
};
/** A user-token tab with fresh grants from this page load. */
const userTab = (grantsAll: boolean, fresh = true): GrantsState => ({
  operatorTab: false,
  pending: false,
  fresh,
  grants: { grantsAll, roles: [grantsAll ? "admin" : "requester"], verbs: [] },
});
let grants = OPERATOR_TAB;

let cleanup: (() => Promise<void>) | undefined;
async function mount() {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const view = () => (
    <GrantsContext.Provider value={grants}>
      <FeedbackDialog />
    </GrantsContext.Provider>
  );
  await act(async () => root.render(view()));
  cleanup = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
  return container;
}
const button = (container: HTMLElement, label: string) =>
  [...container.querySelectorAll("button")].find((b) => b.textContent === label);

beforeEach(() => {
  telemetry = true;
  outcomes = [];
  deferred = [];
  posted.length = 0;
  events.length = 0;
  flowValues = {};
  storedTeamSize = null;
  title = undefined;
  grants = OPERATOR_TAB;
  saves.length = 0;
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});
afterAll(async () => {
  await GlobalRegistrator.unregister();
});

test("the grants decide, not the Title", async () => {
  title = "admin";
  grants = userTab(false);
  expect((await mount()).querySelector('[role="dialog"]')).toBeNull();
  await cleanup?.();
  title = "member";
  grants = userTab(true);
  expect((await mount()).querySelector('[role="dialog"]')).not.toBeNull();
});

test("one tap posts the score on the 0-10 scale, stamped at send time", async () => {
  const container = await mount();
  const openedAt = Date.now();
  await new Promise((resolve) => setTimeout(resolve, 5));
  await act(async () => button(container, "8")?.click());
  expect(posted).toHaveLength(1);
  expect(posted[0]).toMatchObject({
    nps: 8,
    scale: "0-10",
    org_name: "Acme",
  });
  expect(Date.parse(posted[0]?.submitted_at ?? "")).toBeGreaterThan(openedAt);
  expect(container.textContent).toContain("What would make it a 10?");
});

const pressEscape = () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));

test("Escape during a follow-up that then fails keeps the card and its answers", async () => {
  const container = await mount();
  await act(async () => button(container, "7")?.click());
  outcomes = ["defer-error"];
  flowValues = { message: "More docs" };
  await act(async () => button(container, "Submit")?.click());
  await act(async () => pressEscape());
  await act(async () => deferred.shift()?.());
  expect(container.querySelector('[role="dialog"]')).not.toBeNull();
  expect(button(container, "Submit")).toBeDefined();
  expect(events.filter((e) => e.event === "popup.submitted")).toEqual([]);
});

test("Reply to me adds the name and email; unchecked, nothing personal is sent", async () => {
  const container = await mount();
  await act(async () => button(container, "10")?.click());
  expect(document.getElementById("feedback-email")).toBeNull();
  const reply = [...container.querySelectorAll("label")].find((label) =>
    label.textContent?.startsWith("Reply to me"),
  );
  const checkbox = reply?.querySelector("input") as HTMLInputElement;
  expect(checkbox.checked).toBe(false);
  await act(async () => checkbox.click());
  expect((document.getElementById("feedback-email") as HTMLInputElement).value).toBe(
    "dana@acme.com",
  );
  await act(async () => button(container, "Submit")?.click());
  expect(posted[1]).toMatchObject({ name: "Dana Kim", email: "dana@acme.com" });
  expect(events.at(-1)).toMatchObject({
    event: "popup.submitted",
    properties: { has_contact: true, answered: 0 },
  });
});

// `useSubmitFeedback` owns the install ID gating (use-feedback.test.ts).
test("an opted-out install sends no org name", async () => {
  telemetry = false;
  const container = await mount();
  await act(async () => button(container, "10")?.click());
  expect(posted[0]).not.toHaveProperty("org_name");
  expect(posted[0]).toMatchObject({ nps: 10, scale: "0-10" });
});

test("Other adds the Where? text: stored with the answer and posted like the setup step", async () => {
  flowValues = { acquisition_source: "other", acquisition_detail: " A Reddit post " };
  const other = await mount();
  await act(async () => button(other, "9")?.click());
  expect(other.querySelector('[data-question="acquisition_detail"]')?.textContent).toBe("Where?");
  await act(async () => button(other, "Submit")?.click());
  expect(posted.at(-1)).toMatchObject({
    acquisition_source: "other",
    message: "[acquisition] source=other surface=feedback\nA Reddit post",
  });
  expect(saves.at(-1)?.patch).toMatchObject({
    acquisitionSource: "other",
    acquisitionDetail: "A Reddit post",
  });
});

test("An AI assistant asks Which one? and What did you ask?, then stores and posts both", async () => {
  flowValues = {
    acquisition_source: "ai_assistant",
    acquisition_assistant: "claude_code",
    acquisition_prompt: " best agent orchestration tool ",
  };
  const container = await mount();
  await act(async () => button(container, "9")?.click());
  expect(container.querySelector('[data-question="acquisition_assistant"]')?.textContent).toBe(
    "Which one?",
  );
  expect(container.querySelector('[data-question="acquisition_prompt"]')?.textContent).toBe(
    "What did you ask?",
  );
  await act(async () => button(container, "Submit")?.click());
  expect(posted.at(-1)).toMatchObject({
    acquisition_source: "ai_assistant",
    message:
      "[acquisition] source=ai_assistant assistant=claude_code surface=feedback\nbest agent orchestration tool",
  });
  expect(saves.at(-1)?.patch).toMatchObject({
    acquisitionSource: "ai_assistant",
    acquisitionAssistant: "claude_code",
    acquisitionDetail: "best agent orchestration tool",
  });
});

test("What would you tell a colleague? sends 150 characters and refuses 151", async () => {
  const container = await mount();
  await act(async () => button(container, "9")?.click());
  flowValues = { message: "x".repeat(151) };
  await act(async () => button(container, "Submit")?.click());
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("Keep it to 150 characters.");
  expect(posted).toHaveLength(1);

  flowValues = { message: "x".repeat(150) };
  await act(async () => button(container, "Submit")?.click());
  expect(posted.at(-1)?.message).toBe("x".repeat(150));
});
