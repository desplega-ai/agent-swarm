import { describe, expect, test } from "bun:test";
import { loopbackBaseUrl } from "../http/loopback-url";

describe("loopbackBaseUrl", () => {
  test("a wildcard bind is reached on IPv4 loopback", () => {
    expect(loopbackBaseUrl({ address: "::", family: "IPv6", port: 3013 })).toBe(
      "http://127.0.0.1:3013",
    );
    expect(loopbackBaseUrl({ address: "0.0.0.0", family: "IPv4", port: 3013 })).toBe(
      "http://127.0.0.1:3013",
    );
  });

  test("a specific bind is reached on its own address", () => {
    expect(loopbackBaseUrl({ address: "127.0.0.1", family: "IPv4", port: 4000 })).toBe(
      "http://127.0.0.1:4000",
    );
    expect(loopbackBaseUrl({ address: "::1", family: "IPv6", port: 4000 })).toBe(
      "http://[::1]:4000",
    );
    expect(loopbackBaseUrl({ address: "10.0.0.5", family: "IPv4", port: 4000 })).toBe(
      "http://10.0.0.5:4000",
    );
  });
});
