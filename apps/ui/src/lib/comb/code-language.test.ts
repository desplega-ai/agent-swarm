import { describe, expect, test } from "bun:test";
import { prismLanguage, prismLanguageForPath } from "./code-language";

describe("prismLanguage", () => {
  test("no bundled grammar, plain text, or no extension: null (the file stays plain)", () => {
    for (const path of ["/run.sh", "/Cargo.toml", "/a.rb", "/A.java", "/notes.txt", "/app.log"]) {
      expect([path, prismLanguageForPath(path)]).toEqual([path, null]);
    }
    for (const path of ["/Makefile", "/README", "/.env", "/data.csv"]) {
      expect([path, prismLanguageForPath(path)]).toEqual([path, null]);
    }
    expect(prismLanguage("")).toBeNull();
    expect(prismLanguage(null)).toBeNull();
    // Prism's helpers on `Prism.languages` are not grammars.
    expect(prismLanguage("extend")).toBeNull();
    expect(prismLanguage("insertBefore")).toBeNull();
  });
});
