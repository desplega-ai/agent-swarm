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

  // The differential tests below compare against the ICU data in the pinned Bun. If a Bun
  // upgrade turns them red, native output changed and the shim has to follow it.
  const outcome = (run: () => unknown) => {
    try {
      return run();
    } catch (error) {
      return (error as Error).name;
    }
  };
  const mismatches = (cases: Iterable<[label: string, run: (intl: typeof Intl) => unknown]>) => {
    const out: string[] = [];
    let compared = 0;
    for (const [label, run] of cases) {
      compared++;
      const expected = JSON.stringify(outcome(() => run(Intl)));
      const actual = JSON.stringify(outcome(() => run(BoundedIntl)));
      if (actual !== expected) out.push(`${label}: native ${expected}, shim ${actual}`);
    }
    return { compared, first: out.slice(0, 5), total: out.length };
  };

  const DATE_OPTIONS: Record<string, unknown[]> = {
    weekday: [undefined, "short", "long"],
    year: [undefined, "numeric", "2-digit"],
    month: [undefined, "numeric", "2-digit", "short", "long"],
    day: [undefined, "numeric", "2-digit"],
    hour: [undefined, "numeric", "2-digit"],
    minute: [undefined, "numeric", "2-digit"],
    second: [undefined, "numeric", "2-digit"],
    timeZoneName: [undefined, "short", "long"],
    hour12: [undefined, true, false],
  };
  function* optionMatrix(
    axes: Record<string, unknown[]>,
    keys = Object.keys(axes),
  ): Generator<Record<string, unknown>> {
    const [key, ...rest] = keys;
    if (key === undefined) {
      yield {};
      return;
    }
    for (const others of optionMatrix(axes, rest)) {
      for (const value of axes[key] ?? []) yield { ...others, [key]: value };
    }
  }
  // ICU has no regular layout for these ("2026 (day: 5)"), so the shim refuses them.
  const isRefused = (o: Record<string, unknown>) =>
    Boolean(
      (o.year && o.day && !o.month) ||
        (o.weekday && o.month && !o.day && !o.year) ||
        (o.hour && o.second && !o.minute),
    );

  for (const locale of ["en-US", "en-GB"]) {
    test(`matches native DateTimeFormat for every option combination in ${locale}`, () => {
      const midnight = new Date("2026-03-05T00:05:09Z");
      const afternoon = new Date("2026-11-15T14:45:39Z");
      const combinations = [...optionMatrix(DATE_OPTIONS)];
      const result = mismatches(
        combinations
          .filter((options) => !isRefused(options))
          .map((options) => [
            JSON.stringify(options),
            (intl) => {
              const fmt = new intl.DateTimeFormat(locale, { ...options, timeZone: "UTC" });
              return [
                fmt.format(midnight),
                fmt.format(afternoon),
                fmt.formatToParts(midnight),
                fmt.resolvedOptions(),
              ];
            },
          ]),
      );
      expect(result).toEqual({ compared: 23805, first: [], total: 0 });
      const accepted = combinations
        .filter(isRefused)
        .filter(
          (options) =>
            outcome(() => new BoundedIntl.DateTimeFormat(locale, options)) !== "RangeError",
        );
      expect(accepted).toEqual([]);
    });
  }

  test("matches native DateTimeFormat for edge dates and non-Date values", () => {
    const values = [
      ...["0000-06-01", "-000005-06-01", "0005-06-01", "0099-06-01", "+012026-06-01"].map(
        (day) => new Date(`${day}T12:00:00Z`),
      ),
      ...[
        0,
        -1,
        1.9,
        8.64e15,
        -8.64e15,
        8.65e15,
        Number.NaN,
        null,
        "5",
        "2026-03-15",
        true,
        {},
        5n,
      ],
    ];
    const result = mismatches(
      values.flatMap((value) =>
        [{}, { year: "2-digit", month: "numeric" }, { weekday: "long", hour: "numeric" }].map(
          (options): [string, (intl: typeof Intl) => unknown] => [
            `${String(value)} ${JSON.stringify(options)}`,
            (intl) =>
              new intl.DateTimeFormat("en-US", {
                ...(options as Intl.DateTimeFormatOptions),
                timeZone: "UTC",
              }).format(value as Date),
          ],
        ),
      ),
    );
    expect(result).toEqual({ compared: 54, first: [], total: 0 });
  });

  // biome-ignore format: a table of inputs
  const NUMBERS = [
    1.005, -1.005, 0.005, 0.995, 9.995, 999.995, 999999.995, 0.5, 1.5, 2.5, 1234.5678, 12345.6,
    0, -0, -0.001, 1e-7, 5e-324, 1e21, 2 ** 60, 2 ** 70, Number.NaN, Infinity, -Infinity,
    10n, -7n, 12345678901234567890n,
    "1.005", "-1.005", "+1.005", ".5", "5.", ".", "1.2.3", "1e3", "-1E-3", "-0", "", " 12 ", "abc",
    "12345678901234567890.129", "0xffffffffffffffffffff", "-0x10", "1e400", "1e-400", "0e999999999",
    null, undefined, true, {}, [5],
  ];

  test("matches native NumberFormat for every style, grouping and fraction-digit bound", () => {
    const digits = [undefined, 0, 1, 2, 3, 20];
    const result = mismatches(
      (function* () {
        for (const locale of ["en-US", "en-GB"]) {
          for (const options of optionMatrix({
            style: ["decimal", "percent", "USD", "eur", "GBP"],
            useGrouping: [undefined, true, false, "auto", "always", "min2", "true", "", "x"],
            minimumFractionDigits: digits,
            maximumFractionDigits: digits,
          })) {
            const style = String(options.style);
            const resolved =
              style === "decimal" || style === "percent"
                ? options
                : { ...options, style: "currency", currency: style };
            yield [
              `${locale} ${JSON.stringify(resolved)}`,
              (intl: typeof Intl) => {
                const fmt = new intl.NumberFormat(locale, resolved as Intl.NumberFormatOptions);
                return [NUMBERS.map((value) => fmt.format(value as number)), fmt.resolvedOptions()];
              },
            ] as [string, (intl: typeof Intl) => unknown];
          }
        }
      })(),
    );
    expect(result).toEqual({ compared: 3240, first: [], total: 0 });
  });

  test("matches native half-cent rounding", () => {
    const usd = { style: "currency", currency: "USD" } as const;
    const native = new Intl.NumberFormat("en-US", usd);
    const bounded = new BoundedIntl.NumberFormat("en-US", usd);
    const halfCents = Array.from({ length: 2000 }, (_, i) => (i * 10 + 5) / 1000);
    expect(bounded.format(1.005)).toBe("$1.01");
    expect(halfCents.map(bounded.format)).toEqual(halfCents.map(native.format));
  });

  test("works without new and with a detached format, as native does", () => {
    const callable = BoundedIntl as unknown as {
      NumberFormat: (locale: string) => Intl.NumberFormat;
      DateTimeFormat: (locale: string) => Intl.DateTimeFormat;
    };
    const number = callable.NumberFormat("en-US");
    const date = callable.DateTimeFormat("en-US");
    expect(number).toBeInstanceOf(BoundedIntl.NumberFormat);
    expect(date).toBeInstanceOf(BoundedIntl.DateTimeFormat);
    expect([1234.5, 2].map(number.format)).toEqual(["1,234.5", "2"]);
    expect([0].map(date.format)).toEqual(["1/1/1970"]);
    expect(number.format).toBe(number.format);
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
    expect(() => new BoundedIntl.NumberFormat("en-US", { currency: "" })).toThrow(RangeError);
    expect(() => new BoundedIntl.NumberFormat("en-US").format(1e300)).toThrow(RangeError);
    expect(() => new BoundedIntl.DateTimeFormat("constructor")).toThrow(RangeError);
    expect(() => new BoundedIntl.DateTimeFormat("en-US", { timeZone: "constructor" })).toThrow(
      RangeError,
    );
    expect(
      () => new BoundedIntl.DateTimeFormat("en-US", { constructor: "numeric" } as never),
    ).toThrow(RangeError);
  });
});
