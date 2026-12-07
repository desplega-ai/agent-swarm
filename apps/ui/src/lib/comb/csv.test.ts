import { describe, expect, test } from "bun:test";
import { CSV_MAX_ROWS, delimiterFor, parseDelimited } from "./csv";

describe("parseDelimited", () => {
  test("header and rows", () => {
    expect(parseDelimited("a,b\n1,2\n3,4")).toEqual({
      header: ["a", "b"],
      rows: [
        ["1", "2"],
        ["3", "4"],
      ],
      truncated: false,
    });
  });

  test("a quoted comma stays in one field", () => {
    const table = parseDelimited('name,city\nAda,"London, UK"\n');
    expect(table.rows).toEqual([["Ada", "London, UK"]]);
  });

  test("CRLF line ends and a final line break", () => {
    const table = parseDelimited("a,b\r\n1,2\r\n3,4\r\n");
    expect(table.header).toEqual(["a", "b"]);
    expect(table.rows).toEqual([
      ["1", "2"],
      ["3", "4"],
    ]);
  });

  test(`stops at ${CSV_MAX_ROWS.toLocaleString()} rows`, () => {
    const lines = ["n", ...Array.from({ length: CSV_MAX_ROWS + 50 }, (_, index) => String(index))];
    const table = parseDelimited(lines.join("\n"));
    expect(table.rows).toHaveLength(CSV_MAX_ROWS);
    expect(table.rows.at(-1)).toEqual([String(CSV_MAX_ROWS - 1)]);
    expect(table.truncated).toBe(true);
  });
});

describe("delimiterFor", () => {
  test("a semicolon export (comma decimals) parses into its columns", () => {
    const text = '\uFEFFName;Amount;City\n"Smith, J";1,5;Paris\nLee;-2,25;"Rome; IT"\n';
    const delimiter = delimiterFor("/exports/sales.CSV", text);
    expect(delimiter).toBe(";");
    expect(parseDelimited(text, { delimiter })).toEqual({
      header: ["Name", "Amount", "City"],
      rows: [
        ["Smith, J", "1,5", "Paris"],
        ["Lee", "-2,25", "Rome; IT"],
      ],
      truncated: false,
    });
  });
});
