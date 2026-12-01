import { describe, expect, test } from "bun:test";
import { formatRecentOrStamp, formatRelative } from "./relative-time";

const ago = (ms: number) => new Date(Date.now() - ms);

describe("formatRelative", () => {
  test("reads 'just now' for the whole first minute", () => {
    expect(formatRelative(ago(5_000))).toBe("just now");
    expect(formatRelative(ago(45_000))).toBe("just now");
    expect(formatRelative(ago(59_000))).toBe("just now");
  });

  test("counts minutes and hours after that", () => {
    expect(formatRelative(ago(90_000))).toBe("1m ago");
    expect(formatRelative(ago(3 * 3_600_000))).toBe("3h ago");
  });
});

describe("formatRecentOrStamp", () => {
  test("stays relative under a day", () => {
    expect(formatRecentOrStamp(ago(3 * 3_600_000))).toBe("3h ago");
  });

  test("tells apart two rows minutes apart on an older day", () => {
    const first = formatRecentOrStamp(ago(5 * 86_400_000));
    const second = formatRecentOrStamp(ago(5 * 86_400_000 + 4 * 60_000));
    expect(first).not.toBe(second);
    expect(first).not.toContain("ago");
  });
});
