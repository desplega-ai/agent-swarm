import { describe, expect, test } from "bun:test";
import { combPath, parseCombSplat, parsePinId, pinIdFor, resolveRelative } from "./paths";

const IDS = { orgId: "org-1", driveId: "drive-1" };

describe("parseCombSplat", () => {
  test("no trailing slash means a file", () => {
    expect(parseCombSplat({ ...IDS, splat: "comb-qa/notes.md" })).toEqual({
      ...IDS,
      path: "/comb-qa/notes.md",
      isFolder: false,
    });
  });

  test("dot segments are dropped", () => {
    expect(parseCombSplat({ ...IDS, splat: "../../x" }).path).toBe("/x");
    expect(parseCombSplat({ ...IDS, splat: "a/./../b.md" }).path).toBe("/a/b.md");
    expect(parseCombSplat({ ...IDS, splat: "../" })).toEqual({ ...IDS, path: "/", isFolder: true });
  });
});

describe("combPath", () => {
  test("round-trips through a decoded splat", () => {
    for (const path of ["/my docs/notes (v2).md", "/a%20b.md", "/q/100%.md"]) {
      const url = combPath({ ...IDS, path });
      const splat = decodeURIComponent(url.slice("/file/~/org-1/drive-1/".length));
      expect(parseCombSplat({ ...IDS, splat }).path).toBe(path);
    }
  });
});

describe("resolveRelative", () => {
  const from = "/docs/guide/notes.md";

  test("parent links", () => {
    expect(resolveRelative(from, "../x/c.md")).toEqual({ path: "/docs/x/c.md", suffix: "" });
    expect(resolveRelative(from, "../../../../up.md")).toEqual({ path: "/up.md", suffix: "" });
  });

  test("escaped dot segments and separators never leave the drive", () => {
    expect(resolveRelative(from, "%2e%2e/%2e%2e/%2e%2e/settings")).toBeNull();
    expect(resolveRelative(from, "%2E%2E/x.md")).toBeNull();
    expect(resolveRelative(from, ".%2e/x.md")).toBeNull();
    expect(resolveRelative(from, "%2e/x.md")).toBeNull();
    expect(resolveRelative(from, "..%2F..%2Fx")).toBeNull();
    expect(resolveRelative(from, "a%2Fb.md")).toBeNull();
    expect(resolveRelative(from, "..%5C..%5Cx")).toBeNull();
    expect(resolveRelative(from, "..\\..\\x")).toBeNull();
  });

  test("anchors and absolute URLs stay untouched", () => {
    expect(resolveRelative(from, "#anchor")).toBeNull();
    expect(resolveRelative(from, "https://example.com/a.md")).toBeNull();
    expect(resolveRelative(from, "mailto:a@b.c")).toBeNull();
    expect(resolveRelative(from, "//cdn.example.com/x.js")).toBeNull();
    expect(resolveRelative(from, "")).toBeNull();
  });
});

describe("pins", () => {
  test("pinIdFor and parsePinId round-trip files, folders, and the root", () => {
    for (const path of [
      "/comb-qa/",
      "/comb-qa/notes.md",
      "/",
      "/my docs/Q3 plan 100%.md",
      "/a/%20literal/",
      "/%E2%9C%93 done.md",
    ]) {
      const id = pinIdFor({ ...IDS, path });
      expect(parsePinId(id)).toEqual({ ...IDS, path });
    }
    expect(pinIdFor({ ...IDS, path: "/comb-qa/" })).toBe("org-1/drive-1/comb-qa/");
    expect(pinIdFor({ ...IDS, path: "/" })).toBe("org-1/drive-1/");
  });

  test("parsePinId rejects ids without an org and a drive, and dot segments", () => {
    expect(parsePinId("")).toBeNull();
    expect(parsePinId("org-1")).toBeNull();
    expect(parsePinId("org-1/drive-1")).toBeNull();
    expect(parsePinId("/drive-1/a.md")).toBeNull();
    expect(parsePinId("org-1//a.md")).toBeNull();
    expect(parsePinId("org-1/drive-1/../a.md")).toBeNull();
    expect(parsePinId("org-1/drive-1/a/./b.md")).toBeNull();
    for (const id of [
      "o/d/%2e%2e/x",
      "o/d/.%2e/x",
      "o/d/%2E%2e/settings",
      "o/d/a%2Fb",
      "o/d/a%5Cb",
    ]) {
      expect(parsePinId(id)).toBeNull();
    }
  });
});
