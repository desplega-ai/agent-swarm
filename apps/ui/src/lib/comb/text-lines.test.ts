import { describe, expect, test } from "bun:test";
import { splitTextLines } from "./text-lines";

describe("splitTextLines", () => {
  test("LF and CRLF, and a final newline ends the last line", () => {
    expect(splitTextLines("a\r\nb\nc\n")).toEqual({
      shown: ["a", "b", "c"],
      total: 3,
      truncated: false,
    });
    expect(splitTextLines("")).toEqual({ shown: [""], total: 1, truncated: false });
    expect(splitTextLines("a\n\n").shown).toEqual(["a", ""]);
  });
});
