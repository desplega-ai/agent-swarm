import { describe, expect, test } from "bun:test";
import { cleanVersion, stripAnsi } from "./version.ts";

const ESC = "\u001b";

describe("stripAnsi", () => {
  test("strips CSI private-mode sequences (the real-world cursor restore)", () => {
    expect(stripAnsi(`agent-swarm v1.85.0\n${ESC}[?25h`)).toBe("agent-swarm v1.85.0\n");
  });
});

describe("cleanVersion", () => {
  test("real dirty fixture from evals.db → clean semver", () => {
    // Exactly what older runs stored: trailing newline + ESC[?25h from the CLI.
    expect(cleanVersion(`agent-swarm v1.85.0\n${ESC}[?25h`)).toBe("1.85.0");
  });

  test("plain CLI output", () => {
    expect(cleanVersion("agent-swarm v1.85.0")).toBe("1.85.0");
  });

  test("prerelease / build suffixes are kept", () => {
    expect(cleanVersion("agent-swarm v2.0.0-rc.1")).toBe("2.0.0-rc.1");
    expect(cleanVersion("v1.2.3+build.5")).toBe("1.2.3+build.5");
  });

  test("escape-only / empty / nullish input → null", () => {
    expect(cleanVersion(`${ESC}[?25h`)).toBeNull();
    expect(cleanVersion("   \n ")).toBeNull();
    expect(cleanVersion("")).toBeNull();
    expect(cleanVersion(null)).toBeNull();
    expect(cleanVersion(undefined)).toBeNull();
  });
});
