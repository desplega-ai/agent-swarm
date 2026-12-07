import { describe, expect, test } from "bun:test";
import { safeHttpUrl } from "./card-grid-model";

describe("safeHttpUrl", () => {
  test("rejects script, data, relative and protocol-relative URLs", () => {
    expect(safeHttpUrl("javascript:alert(1)")).toBeNull();
    expect(safeHttpUrl("JavaScript:alert(1)")).toBeNull();
    expect(safeHttpUrl("data:image/png;base64,AAAA")).toBeNull();
    expect(safeHttpUrl("/images/a.png")).toBeNull();
    expect(safeHttpUrl("images/a.png")).toBeNull();
    expect(safeHttpUrl("//evil.example/a.png")).toBeNull();
    expect(safeHttpUrl("ftp://example.com/a.png")).toBeNull();
  });
});
