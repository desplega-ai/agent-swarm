import { describe, expect, test } from "bun:test";
import { titleEdit, titleWriteKey, userTitle } from "./user-title";

describe("titleWriteKey", () => {
  test("sends title only to an API that reports 2.16.5 or later", () => {
    expect(titleWriteKey("2.16.5")).toBe("title");
    expect(titleWriteKey("2.17.0")).toBe("title");
    expect(titleWriteKey("2.16.4")).toBe("role");
  });

  test("sends role while the version is unknown", () => {
    expect(titleWriteKey(undefined)).toBe("role");
    expect(titleWriteKey(null)).toBe("role");
    expect(titleWriteKey("")).toBe("role");
  });
});

describe("userTitle", () => {
  test("reads title, else the deprecated role", () => {
    expect(userTitle({ title: "Head of support", role: "Head of support" })).toBe(
      "Head of support",
    );
    expect(userTitle({ role: "Support" })).toBe("Support");
    expect(userTitle({})).toBeUndefined();
  });
});

describe("titleEdit", () => {
  test("no edit sends nothing", () => {
    expect(titleEdit("Support", "Support")).toBeUndefined();
    expect(titleEdit(" Support ", " Support ")).toBeUndefined();
    expect(titleEdit(undefined, "")).toBeUndefined();
  });

  test("clearing a Title of only spaces sends an empty string", () => {
    expect(titleEdit("   ", "")).toBe("");
  });

  test("an edit sends the trimmed text", () => {
    expect(titleEdit("Support", " Support lead ")).toBe("Support lead");
    expect(titleEdit(" Support ", "Support")).toBe("Support");
    expect(titleEdit("Support", "")).toBe("");
  });
});
