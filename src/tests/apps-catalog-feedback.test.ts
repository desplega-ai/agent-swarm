import { describe, expect, test } from "bun:test";
import { parseAppDefinition } from "../apps/definition";

const fixture = (name: string) => Bun.file(new URL(`./fixtures/${name}`, import.meta.url)).json();

const definition = await fixture("catalog-feedback-definition.json.txt");

type Element = { type: string; props: Record<string, unknown>; [key: string]: unknown };
type Elements = Record<string, Element>;

function edit(mutate: (elements: Elements) => void) {
  const copy = structuredClone(definition);
  mutate(copy.pages.main.elements as Elements);
  return copy;
}

async function issuesFor(input: unknown) {
  const parsed = await parseAppDefinition(input);
  return parsed.success ? [] : parsed.issues;
}

async function pathsFor(input: unknown) {
  return (await issuesFor(input)).map((issue) => issue.path);
}

const el = (id: string) => `pages.main.elements.${id}`;

describe("status, feedback, loaders and motion catalog set", () => {
  test("the example app using every new block, prop and ui.toast passes validation", async () => {
    const issues = await issuesFor(definition);
    if (issues.length > 0) console.error(issues);
    expect(issues).toEqual([]);
  });
});

describe("ui.toast", () => {
  const toastStep = (params: Record<string, unknown>) =>
    edit((elements) => {
      elements.alert!.on = { press: [{ action: "ui.toast", params }] };
    });
  const stepPath = `${el("alert")}.on.press.0.params`;

  test("undo.actions steps get the same per-action checks as any chain", async () => {
    const unknownAction = await pathsFor(
      toastStep({ message: "x", undo: { actions: [{ action: "app.explode" }] } }),
    );
    expect(unknownAction).toContain(`${stepPath}.undo.actions.0.action`);

    const unknownModel = await pathsFor(
      toastStep({
        message: "x",
        undo: { actions: [{ action: "app.mutate", params: { model: "nope", op: "create" } }] },
      }),
    );
    expect(unknownModel).toContain(`${stepPath}.undo.actions.0.params.model`);

    const unknownQuery = await pathsFor(
      toastStep({
        message: "x",
        undo: { actions: [{ action: "app.refresh", params: { query: "nope" } }] },
      }),
    );
    expect(unknownQuery).toContain(`${stepPath}.undo.actions.0.params.query`);

    const unknownPage = await pathsFor(
      toastStep({
        message: "x",
        undo: { actions: [{ action: "app.navigate", params: { page: "nope" } }] },
      }),
    );
    expect(unknownPage).toContain(`${stepPath}.undo.actions.0.params.page`);
  });
});

describe("Chips as a Table filter source", () => {
  test("a Chips id roots /ui/<id>/value like Select", async () => {
    const issues = await issuesFor(
      edit((elements) => {
        elements.filters!.children = ["search", "ownerFilter"];
        delete elements.statusChips;
      }),
    );
    expect(issues.map((issue) => issue.path)).toContain(`${el("table")}.props.filters.status`);
  });
});
