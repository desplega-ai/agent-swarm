import { describe, expect, test } from "bun:test";
import { formatCost, formatCostChartTick, formatUsdFixed } from "./cost-format";

describe("formatCost", () => {
  test("handles null, undefined, NaN, negative, and zero", () => {
    expect(formatCost(null)).toBe("—");
    expect(formatCost(undefined)).toBe("—");
    expect(formatCost(Number.NaN)).toBe("—");
    expect(formatCost(-1)).toBe("—");
    expect(formatCost(null, { placeholder: "$0" })).toBe("$0");
    expect(formatCost(0)).toBe("$0");
  });

  test("auto precision keeps sub-cent and sub-dollar rules and adds thousands commas", () => {
    expect(formatCost(0.004)).toBe("<$0.01");
    expect(formatCost(0.0125)).toBe("$0.0125");
    expect(formatCost(0.9999)).toBe("$0.9999");
    expect(formatCost(1)).toBe("$1.00");
    expect(formatCost(99.5)).toBe("$99.50");
    expect(formatCost(999.99)).toBe("$999.99");
    expect(formatCost(1000)).toBe("$1,000.00");
    expect(formatCost(43332.21)).toBe("$43,332.21");
    expect(formatCost(1234567.89)).toBe("$1,234,567.89");
  });

  test("explicit numeric and precise presets include thousands commas", () => {
    expect(formatCost(1234.5, { precision: 2 })).toBe("$1,234.50");
    expect(formatCost(1234.5, { precision: 0 })).toBe("$1,235");
    expect(formatCost(0.0125, { precision: "precise" })).toBe("$0.012500");
    expect(formatCost(1234.5, { precision: "precise" })).toBe("$1,234.500000");
  });

  test("compact precision buckets K and M values", () => {
    expect(formatCost(0.0125, { precision: "compact" })).toBe("$0.013");
    expect(formatCost(1.25, { precision: "compact" })).toBe("$1.25");
    expect(formatCost(12.34, { precision: "compact" })).toBe("$12.3");
    expect(formatCost(125.6, { precision: "compact" })).toBe("$126");
    expect(formatCost(1500.5, { precision: "compact" })).toBe("$1.5K");
    expect(formatCost(3400000, { precision: "compact" })).toBe("$3.4M");
    expect(formatCost(1500000000, { precision: "compact" })).toBe("$1,500.0M");
  });
});

describe("formatUsdFixed", () => {
  test("formats zero and large numbers with commas and fixed decimals", () => {
    expect(formatUsdFixed(0)).toBe("$0.00");
    expect(formatUsdFixed(12.5)).toBe("$12.50");
    expect(formatUsdFixed(1500)).toBe("$1,500.00");
    expect(formatUsdFixed(43332.21)).toBe("$43,332.21");
    expect(formatUsdFixed(1500, 0)).toBe("$1,500");
  });
});

describe("formatCostChartTick", () => {
  test("keeps sub-cent chart ticks distinct and formats larger ticks compactly", () => {
    expect(formatCostChartTick(0)).toBe("$0");
    expect(formatCostChartTick(0.00025)).toBe("$0.00025");
    expect(formatCostChartTick(0.0005)).toBe("$0.0005");
    expect(formatCostChartTick(0.00075)).toBe("$0.00075");
    expect(formatCostChartTick(0.001)).toBe("$0.001");
    expect(formatCostChartTick(0.01)).toBe("$0.010");
    expect(formatCostChartTick(12)).toBe("$12.0");
    expect(formatCostChartTick(1500)).toBe("$1.5K");
    expect(formatCostChartTick(2_500_000)).toBe("$2.5M");
  });
});
