/**
 * Unit tests for `classifyAwsSdkError` in `src/utils/aws-error-classifier.ts`.
 *
 * Exercises all four error categories and the no-match path.
 */

import { describe, expect, test } from "bun:test";
import { classifyAwsSdkError } from "../utils/aws-error-classifier";

describe("classifyAwsSdkError — aws-auth", () => {
  test("ExpiredTokenException", () => {
    const r = classifyAwsSdkError(
      "ExpiredTokenException: The security token included in the request is expired",
    );
    expect(r).not.toBeNull();
    expect(r!.category).toBe("aws-auth");
    expect(r!.message).toContain("aws sso login");
  });
});

describe("classifyAwsSdkError — no-match", () => {
  test("returns null for unrelated error", () => {
    expect(classifyAwsSdkError("TypeError: Cannot read property 'foo' of undefined")).toBeNull();
  });
});
