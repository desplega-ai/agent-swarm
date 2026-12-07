import { describe, expect, test } from "bun:test";
import { parseAppDefinition } from "../apps/definition";

const fixture = (name: string) =>
  Bun.file(new URL(`./fixtures/${name}`, import.meta.url)).json() as Promise<Record<string, any>>;

const definition = await fixture("app-shell-charts-definition.json.txt");

type Elements = Record<string, { type: string; props: Record<string, unknown> }>;

function withProps(page: string, elementId: string, props: Record<string, unknown>) {
  const copy = structuredClone(definition);
  const elements = copy.pages[page].elements as Elements;
  elements[elementId]!.props = { ...elements[elementId]!.props, ...props };
  return copy;
}

async function issuesFor(input: unknown) {
  const parsed = await parseAppDefinition(input);
  return parsed.success ? [] : parsed.issues;
}

describe("Chart, Metric sparkline and the sidebar layout", () => {
  test("the sample app using all three passes validation", async () => {
    const parsed = await parseAppDefinition(definition);
    if (!parsed.success) console.error(parsed.issues);
    expect(parsed.success).toBe(true);
  });

  test("Chart x and series keys are cross-checked against the bound query's model", async () => {
    expect(await issuesFor(withProps("overview", "deploysChart", { x: "day" }))).toContainEqual({
      path: "pages.overview.elements.deploysChart.props.x",
      message: 'unknown or hidden column "day" on model "day"',
    });
    expect(
      await issuesFor(withProps("overview", "deploysChart", { series: [{ key: "deploy" }] })),
    ).toContainEqual({
      path: "pages.overview.elements.deploysChart.props.series.0.key",
      message: 'unknown or hidden column "deploy" on model "day"',
    });
  });
});
