import { describe, expect, test } from "bun:test";
import { cellHasControls, isPhoneControlColumn, linkCell } from "./link-cell-model";

const ROW = {
  repo: "agent-swarm",
  number: 2605,
  url: "https://github.com/desplega-ai/agent-swarm/pull/2605",
  workUrl: "",
  title: "feat(apps): smart links",
};

describe("linkCell", () => {
  test("href reads the URL from another row field and keeps the cell text as the label", () => {
    expect(linkCell({ value: 2605, row: ROW, href: "url", text: "agent-swarm#2605" })).toEqual({
      target: ROW.url,
      label: "agent-swarm#2605",
    });
  });
});

describe("cellHasControls", () => {
  test("link, copy, switch and checkbox cells render their own controls", () => {
    expect(cellHasControls({ kind: "link" })).toBe(true);
    expect(cellHasControls({ kind: "text", href: "url" })).toBe(true);
    expect(cellHasControls({ kind: "copy" })).toBe(true);
    expect(cellHasControls({ kind: "switch" })).toBe(true);
    expect(cellHasControls({ kind: "checkbox" })).toBe(true);
  });
});

describe("isPhoneControlColumn", () => {
  const onChange = [{ action: "app.mutate" }];

  test("an editable checkbox or switch gets a phone control", () => {
    expect(isPhoneControlColumn({ kind: "checkbox", onChange })).toBe(true);
    expect(isPhoneControlColumn({ kind: "switch", onChange })).toBe(true);
  });
});
