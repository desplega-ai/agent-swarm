import { describe, expect, test } from "bun:test";
import { titleEdit, titleWriteKey } from "./user-title";

describe("titleWriteKey", () => {
  test("sends title only to an API that reports 2.16.5 or later", () => {
    expect(titleWriteKey("2.16.5")).toBe("title");
    expect(titleWriteKey("2.17.0")).toBe("title");
    expect(titleWriteKey("2.16.4")).toBe("role");
  });
});

describe("titleEdit", () => {
  test("clearing a Title of only spaces sends an empty string", () => {
    expect(titleEdit("   ", "")).toBe("");
  });

  test("an edit sends the trimmed text", () => {
    expect(titleEdit("Support", " Support lead ")).toBe("Support lead");
    expect(titleEdit(" Support ", "Support")).toBe("Support");
    expect(titleEdit("Support", "")).toBe("");
  });
});
