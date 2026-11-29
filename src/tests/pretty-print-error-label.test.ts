import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { prettyPrintLine } from "../utils/pretty-print";

const ANSI = /\x1b\[[0-9;]*m/g;

let restore: (() => void) | undefined;

afterEach(() => {
  restore?.();
  restore = undefined;
});

function captured(line: string): string {
  const lines: string[] = [];
  const spy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  });
  restore = () => spy.mockRestore();
  prettyPrintLine(line, "worker");
  return lines.map((value) => value.replace(ANSI, "")).join("\n");
}

describe("prettyPrintLine result label", () => {
  test("snake_case is_error without subtype is labelled error", () => {
    const output = captured(
      JSON.stringify({ type: "result", is_error: true, result: "failed" }),
    );
    expect(output).toContain("✗ Done (error)");
    expect(output).not.toContain("Done (success)");
  });

  test("camelCase isError without subtype is labelled error", () => {
    const output = captured(
      JSON.stringify({ type: "result", isError: true, result: "failed" }),
    );
    expect(output).toContain("✗ Done (error)");
  });

  test("successful result without subtype stays labelled success", () => {
    const output = captured(
      JSON.stringify({ type: "result", result: "done" }),
    );
    expect(output).toContain("✓ Done (success)");
  });

  test("explicit subtype stays visible", () => {
    const output = captured(
      JSON.stringify({
        type: "result",
        subtype: "error_max_turns",
        is_error: true,
      }),
    );
    expect(output).toContain("Done (error_max_turns)");
  });
});
