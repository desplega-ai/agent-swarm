import { describe, expect, test } from "bun:test";
import { SANDBOX_WEB_SHIMS } from "../scripts-runtime/executors/quickjs-web-shims";

const loadBoundedIntl = () => {
  const start = SANDBOX_WEB_SHIMS.indexOf("const INTL_MAX_OUTPUT_CHARS");
  const end = SANDBOX_WEB_SHIMS.indexOf("const define = (name, value) =>");
  const snippet = SANDBOX_WEB_SHIMS.slice(start, end);
  return new Function(`${snippet}\nreturn BoundedIntl;`)() as typeof Intl;
};

describe("QuickJS bounded Intl subset", () => {
  const BoundedIntl = loadBoundedIntl();

  test("formats UTC dates consistently with native Intl for supported options", () => {
    const sample = new Date("2026-03-15T14:05:09Z");
    const usDate = new BoundedIntl.DateTimeFormat("en-US", {
      year: "numeric",
      month: "numeric",
      day: "numeric",
      timeZone: "UTC",
    });
    expect(usDate.format(sample)).toBe("3/15/2026");

    const gbDate = new BoundedIntl.DateTimeFormat("en-GB", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      timeZone: "UTC",
    });
    expect(gbDate.format(sample)).toBe("15/03/2026");

    const withTime = new BoundedIntl.DateTimeFormat("en-US", {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      timeZone: "UTC",
      timeZoneName: "short",
    });
    expect(withTime.format(sample)).toBe("Mar 15, 2026, 14:05 UTC");
  });

  test("formats decimal, percent, and supported currency values", () => {
    expect(new BoundedIntl.NumberFormat("en-US").format(12345.678)).toBe("12,345.678");
    expect(new BoundedIntl.NumberFormat("en-US", { style: "percent" }).format(0.42)).toBe("42%");
    expect(
      new BoundedIntl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(99.5),
    ).toBe("$99.50");
    expect(
      new BoundedIntl.NumberFormat("en-GB", {
        style: "currency",
        currency: "EUR",
        useGrouping: false,
      }).format(1234.5),
    ).toBe("\u20ac1234.50");
  });

  test("rejects unsupported locales, time zones, currencies, and options", () => {
    expect(() => new BoundedIntl.DateTimeFormat("fr-FR")).toThrow(RangeError);
    expect(() => new BoundedIntl.DateTimeFormat("en-US", { timeZone: "Europe/Madrid" })).toThrow(
      RangeError,
    );
    expect(
      () => new BoundedIntl.NumberFormat("en-US", { style: "currency", currency: "JPY" }),
    ).toThrow(RangeError);
    expect(() => new BoundedIntl.NumberFormat("en-US", { notation: "compact" })).toThrow(
      RangeError,
    );
    expect(() => new BoundedIntl.DateTimeFormat("constructor")).toThrow(RangeError);
    expect(() => new BoundedIntl.DateTimeFormat("en-US", { timeZone: "constructor" })).toThrow(
      RangeError,
    );
    expect(
      () => new BoundedIntl.DateTimeFormat("en-US", { constructor: "numeric" } as never),
    ).toThrow(RangeError);
  });
});
