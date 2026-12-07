import { describe, expect, test } from "bun:test";
import { shareLinkUrl } from "./share";

describe("shareLinkUrl", () => {
  test("builds the link from the browser's agent-fs URL", () => {
    expect(
      shareLinkUrl("https://fs.example.com/", {
        url: "http://agent-fs:7433/share/abc",
        sharePath: "/share/abc",
      }),
    ).toBe("https://fs.example.com/share/abc");
  });

  test("keeps a path prefix on the endpoint", () => {
    expect(shareLinkUrl("https://ui.example.com/fs", { url: "", sharePath: "/share/abc" })).toBe(
      "https://ui.example.com/fs/share/abc",
    );
  });
});
