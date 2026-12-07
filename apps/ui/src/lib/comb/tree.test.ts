import { describe, expect, test } from "bun:test";
import type { LsEntry } from "../agent-fs/types";
import { type FolderListing, flattenTree, visibleFolders } from "./tree";

const file = (name: string): LsEntry => ({ name, type: "file", size: 1 });
const dir = (name: string): LsEntry => ({ name, type: "directory", size: 0 });

describe("visibleFolders", () => {
  test("skips open folders under a closed parent", () => {
    const expanded = new Set(["/a/", "/a/b/", "/c/d/"]);
    expect(visibleFolders(expanded)).toEqual(["/", "/a/", "/a/b/"]);
  });
});

describe("flattenTree", () => {
  const listings: Record<string, FolderListing> = {
    "/": [file("readme.md"), dir("docs"), dir("empty")],
    "/docs/": [file("b.md"), dir("deep")],
    "/docs/deep/": "loading",
    "/empty/": [],
  };
  const listing = (folder: string) => listings[folder] ?? "loading";

  test("open folders nest one level deeper, with status rows", () => {
    const rows = flattenTree(listing, new Set(["/docs/", "/docs/deep/", "/empty/"]));
    expect(
      rows.map((r) => (r.kind === "entry" ? `${r.level}:${r.path}` : `${r.level}:${r.key}`)),
    ).toEqual([
      "1:/docs/",
      "2:/docs/deep/",
      "3:/docs/deep/:loading",
      "2:/docs/b.md",
      "1:/empty/",
      "2:/empty/:empty",
      "1:/readme.md",
    ]);
    const deep = rows.find((r) => r.kind === "entry" && r.path === "/docs/deep/");
    expect(deep).toMatchObject({ posinset: 1, setsize: 2, isFolder: true });
    const status = rows.filter((r) => r.kind === "status");
    expect(status.map((r) => r.folder)).toEqual(["/docs/deep/", "/empty/"]);
  });
});
