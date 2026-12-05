import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { join } from "node:path";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { MotionGlobalConfig } from "motion/react";
import { act, useLayoutEffect } from "react";
import type { ApprovalQuestion, ApprovalRequest } from "../../../api/types";

// Number keys and Space on a select with an Other answer, through the real
// QuestionFlow and the real approval detail page: both pages own a keydown
// handler, and each must answer the way a click on the option does.

// The detail page's data hooks are stubbed; every other `@/` specifier maps
// to its real file (bun does not resolve vite's alias). Each stub spreads its
// real module, so a later test file in the same process still finds the
// other exports.
let request: ApprovalRequest;
let submitted: Record<string, unknown> | null = null;
const idle = { isPending: false };
const STUBS: Record<string, Record<string, unknown>> = {
  "@/api/hooks/use-approval-requests": {
    useApprovalRequest: () => ({ data: request, isLoading: false }),
    useRespondToApprovalRequest: () => ({
      ...idle,
      mutateAsync: async ({ responses }: { responses: Record<string, unknown> }) => {
        submitted = responses;
        return { approvalRequest: { ...request, status: "approved" } };
      },
    }),
    useCancelApprovalRequest: () => ({ ...idle, mutateAsync: async () => ({}) }),
  },
  "@/api/hooks/use-whoami": { useWhoami: () => ({ data: undefined }) },
  "@/contexts/current-user-context": { useCurrentUser: () => ({ user: null }) },
};
const SRC = join(import.meta.dir, "../../..");
for (const file of new Bun.Glob("**/*.{ts,tsx}").scanSync(SRC)) {
  if (/\.test\.tsx?$/.test(file)) continue;
  const specifier = `@/${file.replace(/\.tsx?$/, "").replace(/\/index$/, "")}`;
  mock.module(specifier, async () => ({
    ...(await import(join(SRC, file))),
    ...STUBS[specifier],
  }));
}

GlobalRegistrator.register();
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
MotionGlobalConfig.skipAnimations = true;
mock.module("@radix-ui/react-use-layout-effect", () => ({ useLayoutEffect }));
afterAll(async () => {
  MotionGlobalConfig.skipAnimations = false;
  await GlobalRegistrator.unregister();
});

const { createRoot } = await import("react-dom/client");
const { MemoryRouter, Route, Routes } = await import("react-router-dom");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { QuestionFlow } = await import("../question-flow");
const { TooltipProvider } = await import("../../ui/tooltip");
const { default: ApprovalRequestDetailPage } = await import(
  "../../../pages/approval-requests/[id]/page"
);

const options = [
  { value: "a", label: "Alpha" },
  { value: "b", label: "Bravo" },
  { value: "c", label: "Charlie" },
  { value: "d", label: "Delta" },
];
const multi: ApprovalQuestion = {
  id: "pick",
  type: "multi-select",
  label: "Pick",
  options,
  allowOther: true,
};
const single: ApprovalQuestion = {
  id: "env",
  type: "single-select",
  label: "Where",
  options,
  allowOther: true,
};

let cleanup: (() => Promise<void>) | null = null;
afterEach(async () => {
  await cleanup?.();
  cleanup = null;
  submitted = null;
  localStorage.clear();
});

type Surface = "QuestionFlow" | "detail page";

async function mount(surface: Surface, question: ApprovalQuestion) {
  let value: unknown;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  if (surface === "QuestionFlow") {
    await act(async () =>
      root.render(
        <TooltipProvider>
          <QuestionFlow
            questions={[question]}
            onSubmit={async (values) => {
              submitted = values;
            }}
            onChange={(values) => {
              value = values[question.id];
            }}
            done={() => <p>Sent</p>}
          />
        </TooltipProvider>,
      ),
    );
  } else {
    request = {
      id: `req-${question.id}`,
      title: "Pick one",
      questions: [question],
      approvers: { policy: "any" },
      status: "pending",
      responses: null,
      approvals: [],
      createdAt: "2026-12-03T10:00:00Z",
      updatedAt: "2026-12-03T10:00:00Z",
    } as unknown as ApprovalRequest;
    const client = new QueryClient();
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <MemoryRouter initialEntries={[`/approval-requests/${request.id}`]}>
              <Routes>
                <Route path="/approval-requests/:id" element={<ApprovalRequestDetailPage />} />
              </Routes>
            </MemoryRouter>
          </TooltipProvider>
        </QueryClientProvider>,
      ),
    );
  }
  cleanup = async () => {
    await act(async () => root.unmount());
    container.remove();
  };

  const other = () =>
    container.querySelector<HTMLInputElement>(
      `input[aria-label="${question.label}: other answer"]`,
    );
  const type = async (text: string) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    // The field is hidden until Other is picked.
    if (!other()) await click("Other");
    await act(async () => other()?.focus());
    for (const ch of text) {
      await act(async () => {
        const input = other();
        setter?.call(input, `${input?.value ?? ""}${ch}`);
        input?.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
  };
  const card = () => container.querySelector<HTMLElement>("[data-question-index]");
  /** Focus leaves the Other input for the card, then the key goes down there. */
  const press = async (key: string, init: KeyboardEventInit = {}) => {
    await act(async () => card()?.focus());
    await act(async () => {
      card()?.dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }),
      );
    });
  };
  async function click(label: string) {
    await act(async () =>
      [...container.querySelectorAll<HTMLElement>('[role="checkbox"], [role="radio"]')]
        .find((el) => el.textContent?.includes(label))
        ?.click(),
    );
  }
  const checked = () =>
    // Option labels only: a fine pointer adds the keycap to the text.
    [...container.querySelectorAll<HTMLElement>('[aria-checked="true"]')]
      .map((el) => options.find((option) => el.textContent?.includes(option.label))?.label)
      .filter(Boolean);
  const otherChecked = () =>
    [...container.querySelectorAll<HTMLElement>('[role="checkbox"], [role="radio"]')]
      .find((el) => el.textContent?.includes("Other"))
      ?.getAttribute("aria-checked") === "true";
  const submit = async () => {
    await press("Enter", { ctrlKey: true });
    return submitted?.[question.id];
  };
  return { value: () => value, other, type, press, click, checked, otherChecked, submit };
}

const surfaces: Surface[] = ["QuestionFlow", "detail page"];

describe.each(surfaces)("%s keyboard picks on a select with Other", (surface) => {
  test("multi-select: key 1 on an option the typed text repeats checks it and keeps the text", async () => {
    const byClick = await mount(surface, multi);
    await byClick.type("a");
    await byClick.click("Alpha");
    const clickState = { checked: byClick.checked(), other: byClick.other()?.value };
    const clickAnswer = await byClick.submit();
    await cleanup?.();
    cleanup = null;
    submitted = null;

    const view = await mount(surface, multi);
    await view.type("a");
    expect(view.checked()).toEqual([]);
    await view.press("1");
    expect(view.checked()).toEqual(["Alpha"]);
    expect(view.other()?.value).toBe("a");
    expect({ checked: view.checked(), other: view.other()?.value }).toEqual(clickState);
    expect(await view.submit()).toEqual(["a"]);
    expect(clickAnswer).toEqual(["a"]);
  });

  test("multi-select: Space on the highlighted option answers like a click", async () => {
    const view = await mount(surface, multi);
    await view.type("a");
    // → highlights Alpha, Space toggles it.
    await view.press("ArrowRight");
    await view.press(" ");
    expect(view.checked()).toEqual(["Alpha"]);
    expect(view.other()?.value).toBe("a");
    await view.press(" ");
    expect(view.checked()).toEqual([]);
    expect(view.other()?.value).toBe("a");
    // The text still answers on its own.
    expect(await view.submit()).toEqual(["a"]);
  });

  test("multi-select: a key on another option keeps the typed answer", async () => {
    const view = await mount(surface, multi);
    await view.type("ap");
    await view.press("2");
    expect(view.checked()).toEqual(["Bravo"]);
    expect(view.other()?.value).toBe("ap");
    expect(await view.submit()).toEqual(["b", "ap"]);
  });

  test("single-select: key 1 on an option the typed text repeats checks it and hides Other", async () => {
    const view = await mount(surface, single);
    await view.type("a");
    expect(view.checked()).toEqual([]);
    await view.press("1");
    expect(view.checked()).toEqual(["Alpha"]);
    expect(view.other()).toBeNull();
    expect(await view.submit()).toBe("a");
  });

  test("single-select: a key replaces a typed answer", async () => {
    const view = await mount(surface, single);
    await view.type("canary");
    await view.press("3");
    expect(view.checked()).toEqual(["Charlie"]);
    expect(view.other()).toBeNull();
    expect(await view.submit()).toBe("c");
  });

  test("multi-select: key 5 (after the options) opens Other and focuses it, again closes it", async () => {
    const view = await mount(surface, multi);
    expect(view.other()).toBeNull();
    await view.press("5");
    expect(view.otherChecked()).toBe(true);
    expect(document.activeElement).toBe(view.other());
    await view.type("ap");
    await view.press("1");
    await view.press("5");
    expect(view.other()).toBeNull();
    expect(view.otherChecked()).toBe(false);
    expect(await view.submit()).toEqual(["a"]);
  });

  test("single-select: key 5 opens Other in place of the pick, an option key hides it", async () => {
    const view = await mount(surface, single);
    await view.press("2");
    expect(view.checked()).toEqual(["Bravo"]);
    await view.press("5");
    expect(view.checked()).toEqual([]);
    expect(document.activeElement).toBe(view.other());
    await view.type("canary");
    expect(await view.submit()).toBe("canary");
  });

  test("single-select: an option key after Other hides the field", async () => {
    const view = await mount(surface, single);
    await view.press("5");
    await view.press("2");
    expect(view.other()).toBeNull();
    expect(view.otherChecked()).toBe(false);
    expect(await view.submit()).toBe("b");
  });

  // An option may carry any string, the Other choice's own value included.
  const taken = [{ value: "agent-swarm:other", label: "Alpha" }, ...options.slice(1)];
  const remount = async (question: ApprovalQuestion) => {
    await cleanup?.();
    cleanup = null;
    submitted = null;
    return mount(surface, question);
  };

  test("a plain select keeps an option valued like the Other choice selectable", async () => {
    let view = await mount(surface, { ...multi, options: taken, allowOther: undefined });
    await view.click("Alpha");
    expect(view.checked()).toEqual(["Alpha"]);
    await view.press("1");
    await view.press("2");
    await view.press("1");
    expect(await view.submit()).toEqual(["b", "agent-swarm:other"]);

    view = await remount({ ...single, options: taken, allowOther: undefined });
    await view.press("1");
    expect(view.checked()).toEqual(["Alpha"]);
    expect(await view.submit()).toBe("agent-swarm:other");
  });

  test("with Other, an option valued like the Other choice stays apart from Other", async () => {
    let view = await mount(surface, { ...multi, options: taken });
    await view.press("1");
    expect(view.checked()).toEqual(["Alpha"]);
    expect(view.other()).toBeNull();
    await view.type("ap");
    expect(await view.submit()).toEqual(["agent-swarm:other", "ap"]);

    view = await remount({ ...single, options: taken });
    await view.click("Alpha");
    expect(view.checked()).toEqual(["Alpha"]);
    expect(view.otherChecked()).toBe(false);
    expect(await view.submit()).toBe("agent-swarm:other");
  });

  test("past nine options, key 0 picks Other and 9 the ninth option", async () => {
    const nine = Array.from({ length: 9 }, (_, i) => ({
      value: `v${i + 1}`,
      label: `Choice ${i + 1}`,
    }));
    const otherButton = (root: Element | null) =>
      [...(root?.querySelectorAll('[role="checkbox"], [role="radio"]') ?? [])].find((el) =>
        el.textContent?.includes("Other"),
      );
    let view = await mount(surface, { ...single, options: nine });
    expect(otherButton(document.body)?.getAttribute("aria-keyshortcuts")).toBe("0");
    await view.press("0");
    expect(view.otherChecked()).toBe(true);
    expect(document.activeElement).toBe(view.other());
    await view.type("canary");
    expect(await view.submit()).toBe("canary");

    view = await remount({ ...multi, options: nine });
    await view.press("9");
    await view.press("0");
    expect(view.otherChecked()).toBe(true);
    await view.type("ap");
    expect(await view.submit()).toEqual(["v9", "ap"]);
  });

  test("a boolean question ignores allowOther: key 0 keeps the Yes pick", async () => {
    const view = await mount(surface, {
      id: "ok",
      type: "boolean",
      label: "Ok?",
      allowOther: true,
    });
    await view.press("1");
    await view.press("0");
    expect(await view.submit()).toBe(true);
  });

  test("a select without Other still toggles from the keyboard", async () => {
    const view = await mount(surface, { ...multi, allowOther: undefined });
    expect(view.otherChecked()).toBe(false);
    await view.press("5");
    expect(view.checked()).toEqual([]);
    await view.press("1");
    await view.press("2");
    await view.press("1");
    expect(view.checked()).toEqual(["Bravo"]);
    expect(await view.submit()).toEqual(["b"]);
  });
});
