import { describe, expect, test } from "bun:test";
import { appUpdateText, isChunkLoadError, parseVersionManifest } from "./app-version";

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

describe("parseVersionManifest", () => {
  test("reads buildId and version", () => {
    expect(parseVersionManifest({ buildId: "abc", version: "2.19.6" })).toEqual({
      buildId: "abc",
      version: "2.19.6",
    });
  });

  test("tolerates manifests written before version was added", () => {
    expect(parseVersionManifest({ buildId: "abc" })).toEqual({ buildId: "abc", version: null });
    expect(parseVersionManifest({ buildId: "abc", version: 3 })).toEqual({
      buildId: "abc",
      version: null,
    });
  });

  test("rejects bodies without a buildId", () => {
    expect(parseVersionManifest({ version: "2.19.6" })).toBeNull();
    expect(parseVersionManifest({ buildId: "  " })).toBeNull();
    expect(parseVersionManifest("<html>")).toBeNull();
    expect(parseVersionManifest(null)).toBeNull();
  });
});

describe("appUpdateText", () => {
  test("names the version jump when versions differ", () => {
    expect(appUpdateText("2.19.6", "2.20.0")).toBe("Dashboard update: v2.19.6 → v2.20.0");
  });

  test("calls a same-version deploy a new build", () => {
    expect(appUpdateText("2.19.6", "2.19.6")).toBe("Dashboard update: new build of v2.19.6");
  });

  test("falls back to generic copy when the deployed version is unknown", () => {
    expect(appUpdateText("2.19.6", null)).toBe("Dashboard update available");
  });
});
