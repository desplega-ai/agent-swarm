import { describe, expect, test } from "bun:test";
import { titleWriteKey, userTitle } from "./user-title";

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
