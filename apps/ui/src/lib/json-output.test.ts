import { describe, expect, test } from "bun:test";
import { parseJsonOutput } from "./json-output";

describe("parseJsonOutput", () => {
  test("parses a JSON object, surrounding whitespace allowed", () => {
    expect(parseJsonOutput('\n  {"verdict":"APPROVE","n":2}\n')).toEqual({
      verdict: "APPROVE",
      n: 2,
    });
  });

  test("parses a message that is only one fenced json block", () => {
    expect(parseJsonOutput('```json\n{\n  "ok": true\n}\n```')).toEqual({ ok: true });
    expect(parseJsonOutput("  ```JSON\r\n[]\r\n```  ")).toEqual([]);
  });
});
