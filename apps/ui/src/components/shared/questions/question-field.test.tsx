import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { MotionGlobalConfig } from "motion/react";
import { act, useLayoutEffect, useState } from "react";
import type { ApprovalQuestion } from "../../../api/types";

// A DOM for the typing and click tests; removed after this file so other
// files keep their server-render environment.
GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
MotionGlobalConfig.skipAnimations = true;
mock.module("@radix-ui/react-use-layout-effect", () => ({ useLayoutEffect }));
afterAll(async () => {
  MotionGlobalConfig.skipAnimations = false;
  await GlobalRegistrator.unregister();
});

// The test runner cannot resolve ui's `@/` alias: each aliased module in this
// component's graph maps to its real file.
mock.module("@/lib/utils", () => require("../../../lib/utils"));
mock.module("@/lib/approval-format", () => require("../../../lib/approval-format"));
mock.module("@/lib/approval-shortcuts", () => require("../../../lib/approval-shortcuts"));
mock.module("@/lib/integrations-catalog", () => require("../../../lib/integrations-catalog"));
mock.module("@/components/ui/button", () => require("../../ui/button"));
mock.module("@/components/ui/dialog", () => require("../../ui/dialog"));
mock.module("@/components/ui/input", () => require("../../ui/input"));
mock.module("@/components/ui/kbd", () => require("../../ui/kbd"));
mock.module("@/components/ui/segmented-control", () => require("../../ui/segmented-control"));
mock.module("@/components/ui/textarea", () => require("../../ui/textarea"));
mock.module("@/components/ui/tooltip", () => require("../../ui/tooltip"));

const { createRoot } = await import("react-dom/client");
const { QuestionField } = await import("./question-field");
const { TooltipProvider } = await import("../../ui/tooltip");
const { missingRequiredResponseIds } = await import("../../../lib/approval-responses");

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
  required: true,
  options,
  minSelections: 2,
  allowOther: true,
};
const single: ApprovalQuestion = {
  id: "env",
  type: "single-select",
  label: "Where",
  required: true,
  options,
  allowOther: true,
};

let unmount: (() => Promise<void>) | null = null;
afterEach(async () => {
  await unmount?.();
  unmount = null;
});

/**
 * QuestionField under a parent that owns the value, like QuestionFlow. `key`
 * applies a number-key choice the way the flows do: a single-select takes the
 * option, a multi-select toggles it at the end of the array.
 */
async function mount(question: ApprovalQuestion) {
  let value: unknown;
  let setOutside: (next: unknown) => void = () => {};
  function Parent() {
    const [current, setCurrent] = useState<unknown>(undefined);
    value = current;
    setOutside = setCurrent;
    return (
      <QuestionField
        question={question}
        value={current}
        onChange={setCurrent}
        disabled={false}
        cursor={-1}
        showKeys={false}
      />
    );
  }
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <TooltipProvider>
        <Parent />
      </TooltipProvider>,
    ),
  );
  unmount = async () => {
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
    for (const ch of text) {
      await act(async () => {
        const input = other();
        setter?.call(input, `${input?.value ?? ""}${ch}`);
        input?.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
  };
  const clear = async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(other(), "");
      other()?.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  function choice(label: string) {
    return [...container.querySelectorAll<HTMLElement>('[role="checkbox"], [role="radio"]')].find(
      (el) => el.textContent?.includes(label),
    );
  }
  async function click(label: string) {
    await act(async () => choice(label)?.click());
  }
  // The checked options; `otherChecked` reports the Other choice.
  const checked = () =>
    [...container.querySelectorAll<HTMLElement>('[aria-checked="true"]')]
      .map((el) => el.textContent?.trim())
      .filter((label) => label !== "Other");
  const otherChecked = () => choice("Other")?.getAttribute("aria-checked") === "true";
  const key = async (option: string) =>
    act(async () => {
      if (question.type === "single-select") return setOutside(option);
      const selected = Array.isArray(value) ? (value as string[]) : [];
      setOutside(
        selected.includes(option) ? selected.filter((v) => v !== option) : [...selected, option],
      );
    });
  return { value: () => value, other, type, clear, click, checked, otherChecked, key };
}

describe("multi-select Other", () => {
  test("typing through an option value adds no answer", async () => {
    const view = await mount(multi);
    await view.type("a");
    expect(view.value()).toEqual(["a"]);
    // The typed `a` is the Other answer, not a checked Alpha.
    expect(view.checked()).toEqual([]);
    await view.type("p");
    expect(view.value()).toEqual(["ap"]);
    expect(view.other()?.value).toBe("ap");
    expect(view.checked()).toEqual([]);
    // One typed answer does not meet a two-selection minimum.
    expect(missingRequiredResponseIds([multi], { pick: view.value() })).toEqual(["pick"]);
  });

  test("a click and a number key keep the typed answer apart from the checks", async () => {
    const view = await mount(multi);
    await view.click("Alpha");
    await view.type("a");
    // It repeats a checked option: no second entry.
    expect(view.value()).toEqual(["a"]);
    await view.type("p");
    expect(view.value()).toEqual(["a", "ap"]);
    await view.key("b");
    expect(view.value()).toEqual(["a", "ap", "b"]);
    expect(view.checked()).toEqual(["Alpha", "Bravo"]);
    await view.key("a");
    await view.click("Bravo");
    expect(view.value()).toEqual(["ap"]);
    expect(view.checked()).toEqual([]);
    await view.clear();
    expect(view.value()).toEqual([]);
  });

  test("unchecking an option the text repeats keeps the text as the answer", async () => {
    const view = await mount(multi);
    await view.click("Alpha");
    await view.type("a");
    await view.click("Alpha");
    expect(view.value()).toEqual(["a"]);
    expect(view.other()?.value).toBe("a");
    expect(view.checked()).toEqual([]);
  });
});

describe("single-select Other", () => {
  test("a click on an option clears the typed answer", async () => {
    const view = await mount(single);
    await view.type("canary");
    expect(view.value()).toBe("canary");
    expect(view.checked()).toEqual([]);
    await view.click("Bravo");
    expect(view.value()).toBe("b");
    expect(view.other()).toBeNull();
    expect(view.checked()).toEqual(["Bravo"]);
  });

  test("a number key clears the typed answer", async () => {
    const view = await mount(single);
    await view.type("canary");
    await view.key("c");
    expect(view.value()).toBe("c");
    expect(view.other()).toBeNull();
    expect(view.checked()).toEqual(["Charlie"]);
  });

  test("a segmented pick clears the typed answer too", async () => {
    const view = await mount({ ...single, options: options.slice(0, 2) });
    await view.type("canary");
    await view.click("Bravo");
    expect(view.value()).toBe("b");
    expect(view.other()).toBeNull();
  });

  test("typing after a pick replaces it", async () => {
    const view = await mount(single);
    await view.click("Alpha");
    await view.type("ap");
    expect(view.value()).toBe("ap");
    expect(view.checked()).toEqual([]);
  });
});

describe("Other is hidden until picked", () => {
  test("multi-select: the field shows on an Other click and a second click drops it", async () => {
    const view = await mount(multi);
    expect(view.other()).toBeNull();
    expect(view.otherChecked()).toBe(false);
    await view.click("Other");
    expect(view.otherChecked()).toBe(true);
    expect(document.activeElement).toBe(view.other());
    await view.type("ap");
    await view.click("Bravo");
    expect(view.value()).toEqual(["b", "ap"]);
    await view.click("Other");
    expect(view.other()).toBeNull();
    expect(view.value()).toEqual(["b"]);
  });

  test("single-select: Other replaces the pick, an option pick hides Other again", async () => {
    const view = await mount(single);
    await view.click("Alpha");
    await view.click("Other");
    expect(view.value()).toBe("");
    expect(view.checked()).toEqual([]);
    expect(document.activeElement).toBe(view.other());
    await view.type("canary");
    expect(view.value()).toBe("canary");
    await view.click("Bravo");
    expect(view.other()).toBeNull();
    expect(view.otherChecked()).toBe(false);
    expect(view.value()).toBe("b");
  });
});

describe("select without Other", () => {
  test("shows no Other field and toggles as before", async () => {
    const view = await mount({ ...multi, allowOther: undefined });
    expect(view.other()).toBeNull();
    expect(view.otherChecked()).toBe(false);
    expect(document.body.textContent).not.toContain("Other");
    await view.click("Alpha");
    await view.click("Bravo");
    await view.click("Alpha");
    expect(view.value()).toEqual(["b"]);
  });
});
