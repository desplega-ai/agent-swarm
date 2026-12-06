import { describe, expect, test } from "bun:test";
import { addressSpaceOf, withAddressSpace } from "./local-network";

describe("addressSpaceOf", () => {
  test("local: private, link-local, and CGNAT IPv4; ULA and link-local IPv6", () => {
    expect(addressSpaceOf("http://10.0.0.5:3013")).toBe("local");
    expect(addressSpaceOf("http://172.16.0.1")).toBe("local");
    expect(addressSpaceOf("http://172.31.255.255")).toBe("local");
    expect(addressSpaceOf("http://192.168.1.20:3013")).toBe("local");
    expect(addressSpaceOf("http://169.254.10.1")).toBe("local");
    expect(addressSpaceOf("http://100.101.102.103:3013")).toBe("local");
    expect(addressSpaceOf("http://[fd12:3456::1]:3013")).toBe("local");
    expect(addressSpaceOf("http://[fe80::1]")).toBe("local");
  });

  test("null: public hosts and IPs, names that need DNS, relative or invalid URLs", () => {
    expect(addressSpaceOf("https://silent-flowers-show.lt.desplega.ai")).toBeNull();
    expect(addressSpaceOf("http://8.8.8.8")).toBeNull();
    expect(addressSpaceOf("http://172.32.0.1")).toBeNull();
    expect(addressSpaceOf("http://100.128.0.1")).toBeNull();
    expect(addressSpaceOf("http://[2001:4860::8888]")).toBeNull();
    expect(addressSpaceOf("http://[fc::1]")).toBeNull();
    expect(addressSpaceOf("http://0.0.0.0:3013")).toBeNull();
    expect(addressSpaceOf("http://localhost.example.com")).toBeNull();
    expect(addressSpaceOf("http://printer.local")).toBeNull();
    expect(addressSpaceOf("/api/health")).toBeNull();
    expect(addressSpaceOf("")).toBeNull();
  });
});

describe("withAddressSpace", () => {
  test("adds the hint only for a host with a known address space", () => {
    const init = { headers: { Authorization: "Bearer fake" } };
    expect(withAddressSpace("http://localhost:3013/health", init)).toEqual({
      ...init,
      targetAddressSpace: "loopback",
    });
    expect(withAddressSpace("http://192.168.1.20:3013/health", init)).toEqual({
      ...init,
      targetAddressSpace: "local",
    });
    expect(withAddressSpace("http://box.local:3013/health", init)).toBe(init);
    expect(withAddressSpace("https://swarm.example.com/health", init)).toBe(init);
    expect(withAddressSpace("/health", init)).toBe(init);
  });
});
