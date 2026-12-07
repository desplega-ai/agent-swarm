import { describe, expect, test } from "bun:test";
import { getFileKind } from "./file-kinds";

describe("getFileKind", () => {
  test("binary files get the fallback, whatever the content type", () => {
    for (const name of ["blob.bin", "a.zip", "a.docx", "a.mkv", "a.woff2"]) {
      expect(getFileKind(name, "application/octet-stream", 10)).toBe("fallback");
    }
    expect(getFileKind("a.bin", "text/plain")).toBe("fallback");
  });
});
