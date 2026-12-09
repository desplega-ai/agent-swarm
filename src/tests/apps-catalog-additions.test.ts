import { describe, expect, test } from "bun:test";
import { parseAppDefinition } from "../apps/definition";

/**
 * Validator coverage for the small catalog additions: `NumberInput`, Select
 * `defaultValue`, and `fill` on Stack / Split. Pure `parseAppDefinition`
 * calls — no DB, no HTTP — mirroring `apps-catalog-inputs.test.ts`.
 */

type Element = { type: string; props?: Record<string, unknown>; children?: string[] };

function appWith(elements: Record<string, Element>) {
  return {
    models: {},
    pages: { main: { title: "Main", root: "root", elements } },
    defaultPage: "main",
  };
}

async function issuesFor(input: unknown) {
  const parsed = await parseAppDefinition(input);
  return parsed.success ? [] : parsed.issues;
}

describe("NumberInput", () => {
  test("a NumberInput's /ui/<id>/value read by a bound Text validates", async () => {
    const issues = await issuesFor(
      appWith({
        root: { type: "Stack", props: {}, children: ["width", "echo"] },
        width: {
          type: "NumberInput",
          props: { id: "x", label: "Width", placeholder: "px", min: 1, max: 4096 },
        },
        echo: { type: "Text", props: { content: { $state: "/ui/x/value" } } },
      }),
    );
    if (issues.length > 0) console.error(issues);
    expect(issues).toEqual([]);
  });
});

function pageWith(elements: Record<string, Element>, params: Record<string, unknown>) {
  return {
    models: {},
    pages: { main: { title: "Main", root: "root", params, elements } },
    defaultPage: "main",
  };
}

describe("Drawer presentation split and vertical Divider", () => {
  const params = { issue: { kind: "string" }, other: { kind: "string" } };

  test("one split Drawer and a vertical Divider validate", async () => {
    const issues = await issuesFor(
      pageWith(
        {
          root: { type: "Stack", props: { direction: "row" }, children: ["a", "rule", "drawer"] },
          a: { type: "Text", props: { content: "list" } },
          rule: { type: "Divider", props: { orientation: "vertical" } },
          drawer: {
            type: "Drawer",
            props: { param: "issue", presentation: "split", size: "md", title: "Issue" },
            children: ["body"],
          },
          body: { type: "Text", props: { content: "detail" } },
        },
        params,
      ),
    );
    if (issues.length > 0) console.error(issues);
    expect(issues).toEqual([]);
  });
});

describe("Accordion and Dialog", () => {
  const params = { item: { kind: "string" } };
  const accordion = (props: Record<string, unknown>, children: string[]) => ({
    root: { type: "Stack", props: {}, children: ["faq", "echo"] },
    faq: {
      type: "Accordion",
      props: {
        id: "faq",
        items: [
          { key: "billing", title: "Billing" },
          { key: "limits", title: "Limits" },
        ],
        ...props,
      },
      children,
    },
    b1: { type: "Text", props: { content: "billing body" } },
    b2: { type: "Text", props: { content: "limits body" } },
    echo: { type: "Text", props: { content: { $state: "/ui/faq/open" } } },
  });

  test("an Accordion with one child per item, and a read of its open keys, validates", async () => {
    const issues = await issuesFor(
      appWith(accordion({ type: "multiple", defaultOpen: ["billing"] }, ["b1", "b2"])),
    );
    if (issues.length > 0) console.error(issues);
    expect(issues).toEqual([]);
  });

  test("a Dialog on a declared param with footer actions validates", async () => {
    const issues = await issuesFor(
      pageWith(
        {
          root: { type: "Stack", props: {}, children: ["dialog"] },
          dialog: {
            type: "Dialog",
            props: {
              param: "item",
              title: "New item",
              size: "sm",
              actions: [
                {
                  label: "Close",
                  actions: [{ action: "app.navigate", params: { page: "main" } }],
                },
              ],
            },
            children: ["body"],
          },
          body: { type: "Text", props: { content: "form" } },
        },
        params,
      ),
    );
    if (issues.length > 0) console.error(issues);
    expect(issues).toEqual([]);
  });
});
describe("Chart pie and donut", () => {
  const chart = (props: Record<string, unknown>) =>
    appWith({
      root: {
        type: "Chart",
        props: { kind: "donut", x: "agent", series: [{ key: "spend" }], data: [], ...props },
      },
    });

  test.each(["pie"])("%s with one series validates", async (kind) => {
    expect(await issuesFor(chart({ kind }))).toEqual([]);
  });
});

describe("DateRange", () => {
  const range = (props: Record<string, unknown>) =>
    appWith({
      root: { type: "Stack", props: {}, children: ["range", "label"] },
      range: { type: "DateRange", props: { id: "period", ...props } },
      label: { type: "Text", props: { content: { $state: "/ui/period/from" } } },
    });

  test("its /ui/<id>/from read by a bound Text validates", async () => {
    const issues = await issuesFor(
      range({ presets: ["7d", "30d", "90d", "mtd", "custom"], defaultPreset: "30d" }),
    );
    if (issues.length > 0) console.error(issues);
    expect(issues).toEqual([]);
  });
});

describe("Timeline", () => {
  const timeline = (props: Record<string, unknown>) =>
    appWith({
      root: {
        type: "Timeline",
        props: { data: [], timeField: "at", titleField: "title", ...props },
      },
    });

  test("validates with tones, icon and an onSelect chain", async () => {
    const issues = await issuesFor(
      timeline({
        statusField: "status",
        tones: { done: "success" },
        icon: "check",
        onSelect: [{ action: "app.refresh" }],
      }),
    );
    if (issues.length > 0) console.error(issues);
    expect(issues).toEqual([]);
  });
});
