import { describe, expect, test } from "bun:test";
import { isChunkLoadError } from "./app-version";

describe("isChunkLoadError", () => {
  test("matches the MIME-type error from a missing chunk served as index.html", () => {
    const error = new TypeError(
      "'text/html' is not a valid JavaScript MIME type for module script 'https://app.agent-swarm.dev/assets/usage-content-BlbcrqtL.js'",
    );
    expect(isChunkLoadError(error)).toBe(true);
  });

  test("ignores ordinary render errors and non-errors", () => {
    expect(isChunkLoadError(new TypeError("Cannot read properties of undefined"))).toBe(false);
    expect(isChunkLoadError(new Error("Failed to fetch"))).toBe(false);
    expect(isChunkLoadError("Failed to fetch dynamically imported module")).toBe(false);
    expect(isChunkLoadError(null)).toBe(false);
  });
});
