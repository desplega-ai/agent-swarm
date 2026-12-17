import { describe, expect, test } from "bun:test";
import { isWriteMethod, trackWrite, writesInFlight } from "./writes-in-flight";

describe("trackWrite", () => {
  test("counts a write until it settles, also when it fails", async () => {
    let finish = () => {};
    const write = trackWrite(
      "POST",
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    expect(writesInFlight()).toBe(1);
    finish();
    await write;
    expect(writesInFlight()).toBe(0);

    await expect(trackWrite("PUT", () => Promise.reject(new Error("boom")))).rejects.toThrow(
      "boom",
    );
    expect(writesInFlight()).toBe(0);
  });

  test("never counts reads", async () => {
    let finish = () => {};
    const read = trackWrite(
      undefined,
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    expect(writesInFlight()).toBe(0);
    finish();
    await read;
  });
});

describe("isWriteMethod", () => {
  test("GET, HEAD and OPTIONS read; everything else writes", () => {
    for (const method of [undefined, "GET", "get", "HEAD", "OPTIONS"]) {
      expect(isWriteMethod(method)).toBe(false);
    }
    for (const method of ["POST", "put", "PATCH", "DELETE"]) {
      expect(isWriteMethod(method)).toBe(true);
    }
  });
});
