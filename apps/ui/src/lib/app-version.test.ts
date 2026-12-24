import { describe, expect, test } from "bun:test";
import {
  appUpdateText,
  isChunkLoadError,
  manifestReadOrder,
  parseVersionManifest,
  pendingAfterChunkError,
  pendingAfterManifest,
  shouldLoadUpdateOnNavigation,
} from "./app-version";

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

describe("pendingAfterManifest", () => {
  const manifestB = { buildId: "build-b", version: "2.20.0" };
  const manifestA = { buildId: "build-a", version: "2.19.6" };

  test("a different build marks the update pending with its version", () => {
    expect(pendingAfterManifest(null, manifestB, "build-a")).toEqual({
      version: "2.20.0",
      chunkFailed: false,
    });
  });

  test("a rollback to the running build clears a manifest-only update", () => {
    const pending = pendingAfterManifest(null, manifestB, "build-a");
    expect(pendingAfterManifest(pending, manifestA, "build-a")).toBeNull();
  });

  test("a rollback keeps an update a chunk failure proved, without the stale version", () => {
    const pending = pendingAfterChunkError(pendingAfterManifest(null, manifestB, "build-a"));
    expect(pendingAfterManifest(pending, manifestA, "build-a")).toEqual({
      version: null,
      chunkFailed: true,
    });
  });

  test("an unreadable manifest changes nothing", () => {
    const pending = { version: "2.20.0", chunkFailed: false };
    expect(pendingAfterManifest(pending, null, "build-a")).toBe(pending);
    expect(pendingAfterManifest(null, null, "build-a")).toBeNull();
  });
});

describe("manifestReadOrder", () => {
  test("reads that answer in order all apply", () => {
    const order = manifestReadOrder();
    const first = order.start();
    expect(order.apply(first)).toBe(true);
    const second = order.start();
    expect(order.apply(second)).toBe(true);
  });

  test("an answer that lands after a newer read applied is dropped", () => {
    const order = manifestReadOrder();
    const slow = order.start();
    const fast = order.start();
    expect(order.apply(fast)).toBe(true);
    expect(order.apply(slow)).toBe(false);
  });

  test("an older answer still applies while the newer read has not applied", () => {
    const order = manifestReadOrder();
    const slow = order.start();
    order.start(); // gave no manifest: never applied
    expect(order.apply(slow)).toBe(true);
  });
});

describe("pendingAfterChunkError", () => {
  test("keeps a known version and marks the chunk failure", () => {
    expect(pendingAfterChunkError({ version: "2.20.0", chunkFailed: false })).toEqual({
      version: "2.20.0",
      chunkFailed: true,
    });
    expect(pendingAfterChunkError(null)).toEqual({ version: null, chunkFailed: true });
  });
});

describe("shouldLoadUpdateOnNavigation", () => {
  const pending = { version: "2.20.0", chunkFailed: false };

  test("loads on a new pathname with an update pending", () => {
    expect(
      shouldLoadUpdateOnNavigation({
        pending,
        fromPathname: "/sessions/1",
        toPathname: "/schedules",
        sending: false,
      }),
    ).toBe(true);
  });

  test("stays client-side while a send is in flight", () => {
    expect(
      shouldLoadUpdateOnNavigation({
        pending,
        fromPathname: "/sessions/1",
        toPathname: "/schedules",
        sending: true,
      }),
    ).toBe(false);
  });

  test("stays client-side for search-only changes and without an update", () => {
    expect(
      shouldLoadUpdateOnNavigation({
        pending,
        fromPathname: "/tasks",
        toPathname: "/tasks",
        sending: false,
      }),
    ).toBe(false);
    expect(
      shouldLoadUpdateOnNavigation({
        pending: null,
        fromPathname: "/tasks",
        toPathname: "/schedules",
        sending: false,
      }),
    ).toBe(false);
  });
});
