import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { MotionGlobalConfig } from "motion/react";
import { act, forwardRef, type ReactNode, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import type { ApprovalQuestion } from "../../api/types";

// A DOM for the render and click tests; removed after this file so other
// files keep their server-render environment.
GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// happy-dom rejects a cancelled Web Animation, which motion does on unmount.
MotionGlobalConfig.skipAnimations = true;
// Radix picks a no-op layout effect when it first loads with no document.
mock.module("@radix-ui/react-use-layout-effect", () => ({ useLayoutEffect }));
afterAll(async () => {
  MotionGlobalConfig.skipAnimations = false;
  await GlobalRegistrator.unregister();
});

// The test runner cannot resolve ui's `@/` alias, so each aliased module in
// this component's graph maps to its real file. Factories use require (see
// submit-bar.test.tsx).
mock.module("@/lib/utils", () => require("../../lib/utils"));
mock.module("@/lib/approval-format", () => require("../../lib/approval-format"));
mock.module("@/lib/approval-shortcuts", () => require("../../lib/approval-shortcuts"));
mock.module("@/lib/plain-text", () => require("../../lib/plain-text"));
mock.module("@/components/kibo-ui/spinner", () => require("../../components/kibo-ui/spinner"));
mock.module("@/components/ui/spinner", () => require("../../components/ui/spinner"));
mock.module("@/components/ui/alert-dialog", () => require("../../components/ui/alert-dialog"));
mock.module("@/components/ui/button", () => require("../../components/ui/button"));
mock.module("@/components/ui/tooltip", () => require("../../components/ui/tooltip"));
mock.module("@/components/ui/dialog", () => require("../../components/ui/dialog"));
mock.module("@/components/ui/kbd", () => require("../../components/ui/kbd"));
mock.module("@/components/shared/fade-in", () => require("./fade-in"));
mock.module("@/components/shared/questions/keyboard", () => require("./questions/keyboard"));
// SubmitBar is the real one: these tests cover what QuestionFlow hands it.
mock.module("@/components/shared/questions/submit-bar", () => require("./questions/submit-bar"));
// The cards are out of scope here (and pull in markdown rendering).
mock.module("@/components/shared/questions/question-card", () => ({
  QuestionCard: forwardRef<HTMLElement, { children?: ReactNode; beam: boolean }>(
    ({ children, beam }, ref) => (
      <section ref={ref} data-beam={beam}>
        {children}
      </section>
    ),
  ),
}));
mock.module("@/components/shared/questions/question-line", () => ({
  QuestionLine: () => null,
  QuestionText: () => null,
}));
mock.module("@/components/shared/questions/option-pickers", () =>
  require("./questions/option-pickers"),
);
mock.module("@/components/shared/questions/question-field", () => ({
  QuestionField: () => null,
  optionValues: (question: ApprovalQuestion) =>
    question.type === "boolean" ? ["yes", "no"] : (question.options ?? []).map((o) => o.value),
}));

const { QuestionFlow } = await import("./question-flow");
const { TooltipProvider } = await import("../../components/ui/tooltip");

const textQuestion = { id: "email", type: "text", label: "Email" } as ApprovalQuestion;
const approvalQuestion = { id: "go", type: "approval", label: "Approve?" } as ApprovalQuestion;

async function mount(props: {
  questions: ApprovalQuestion[];
  initialValues?: Record<string, unknown>;
  submitLabel?: string;
  beam?: boolean;
  onSubmit?: () => Promise<void>;
  onChange?: (values: Record<string, unknown>) => void;
  embedded?: boolean;
}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <TooltipProvider>
        <QuestionFlow
          questions={props.questions}
          initialValues={props.initialValues}
          submitLabel={props.submitLabel}
          beam={props.beam}
          embedded={props.embedded}
          onSubmit={props.onSubmit ?? (async () => {})}
          onChange={props.onChange}
          done={() => <p>Sent</p>}
        />
      </TooltipProvider>,
    );
  });
  // SubmitBar's submit button is the one carrying the Mod+Enter shortcut.
  const submitButton = () =>
    container.querySelector<HTMLButtonElement>(
      'button[aria-keyshortcuts="Control+Enter Meta+Enter"]',
    );
  const unmount = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
  return { container, submitButton, unmount };
}

describe("QuestionFlow without a bar from the page", () => {
  test("draws its own count and button", async () => {
    const view = await mount({ questions: [approvalQuestion], embedded: true });
    expect(view.container.querySelector('[role="progressbar"]')).not.toBeNull();
    expect(view.container.textContent).toContain("0of 1 answered");
    expect(view.submitButton()?.textContent).toContain("Submit");
    await view.unmount();
  });
});

describe("QuestionFlow moving border", () => {
  const beams = async (beam?: boolean) => {
    const view = await mount({
      questions: [textQuestion, approvalQuestion, { ...approvalQuestion, id: "ship" }],
      initialValues: { email: "demo@example.com" },
      beam,
    });
    const marks = [...view.container.querySelectorAll("section")].map((card) => card.dataset.beam);
    await view.unmount();
    return marks;
  };

  test("marks only the first open question", async () => {
    expect(await beams(true)).toEqual(["false", "true", "false"]);
  });

  test("stays off on an optional form", async () => {
    expect(await beams()).toEqual(["false", "false", "false"]);
  });
});

describe("QuestionFlow submit label", () => {
  test("a click on the labelled button submits the flow", async () => {
    const onSubmit = mock(async () => {});
    const view = await mount({
      questions: [textQuestion],
      initialValues: { email: "demo@example.com" },
      submitLabel: "Send me the Slack Connect invite",
      onSubmit,
    });
    await act(async () => view.submitButton()?.click());
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith({ email: "demo@example.com" });
    await view.unmount();
  });
});

describe("QuestionFlow keys with two flows mounted", () => {
  // React derives onPointerEnter from a bubbling pointerover on the flow root.
  const hover = (view: { container: HTMLElement }) =>
    view.container.firstElementChild?.dispatchEvent(
      new PointerEvent("pointerover", { bubbles: true }),
    );
  const press = (init: KeyboardEventInit) =>
    (document.activeElement ?? document.body).dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }),
    );

  // A failed expect skips the test's own unmount; a leaked flow would take the next test's keys.
  let mounted: { unmount: () => Promise<void> } | null = null;
  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
  });

  async function mountTwo(initialValues?: Record<string, unknown>) {
    const first = { onSubmit: mock(async () => {}), onChange: mock(() => {}) };
    const second = { onSubmit: mock(async () => {}), onChange: mock(() => {}) };
    const a = await mount({ questions: [approvalQuestion], initialValues, ...first });
    const b = await mount({ questions: [approvalQuestion], initialValues, ...second });
    mounted = {
      unmount: async () => {
        await a.unmount();
        await b.unmount();
      },
    };
    return { a, b, first, second };
  }

  test("hover the first, focus the second: Mod+Enter submits the focused flow", async () => {
    const view = await mountTwo({ go: { approved: true } });
    await act(async () => hover(view.a));
    await act(async () => view.b.submitButton()?.focus());
    await act(async () => press({ key: "Enter", ctrlKey: true }));
    expect(view.second.onSubmit).toHaveBeenCalledTimes(1);
    expect(view.first.onSubmit).not.toHaveBeenCalled();
  });
});
