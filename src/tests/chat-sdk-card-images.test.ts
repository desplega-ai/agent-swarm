import { describe, expect, test } from "bun:test";
import type { CardElement } from "chat";
import {
  type ChartChild,
  cardElementSvgs,
  renderCardElementPngs,
  splitCardImages,
  type TableChild,
} from "../integrations/chat-sdk/card-images";

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Width and height from the IHDR chunk. */
function pngSize(png: Uint8Array): { width: number; height: number } {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

/** The text of every `<text>` node, in order, with spaces removed. */
function svgText(svgs: { svg: string }[]): string {
  return svgs
    .flatMap(({ svg }) => [...svg.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((m) => m[1]))
    .join("")
    .replace(/&amp;/g, "&")
    .replace(/ /g, "");
}

function expectTelegramPhoto(png: Uint8Array): void {
  expect([...png.slice(0, 8)]).toEqual(SIGNATURE);
  const { width, height } = pngSize(png);
  expect(width + height).toBeLessThanOrEqual(10_000);
  expect(Math.max(width, height) / Math.min(width, height)).toBeLessThanOrEqual(20);
  expect(png.byteLength).toBeLessThanOrEqual(10 * 1024 * 1024);
}

const bar: ChartChild = {
  type: "chart",
  title: "Deploys per day",
  chart: {
    type: "bar",
    categories: ["Mon", "Tue", "Wed"],
    xLabel: "Day",
    yLabel: "Deploys",
    series: [
      {
        name: "web",
        data: [
          { label: "Mon", value: 180 },
          { label: "Tue", value: -20 },
          { label: "Wed", value: 195 },
        ],
      },
      {
        name: "api",
        data: [
          { label: "Mon", value: 80 },
          { label: "Tue", value: 110 },
          { label: "Wed", value: 95 },
        ],
      },
    ],
  },
};
const pie: ChartChild = {
  type: "chart",
  title: "Share",
  chart: { type: "pie", segments: [{ label: "only", value: 3 }] },
};

function table(rows: number, cell = "web"): TableChild {
  return {
    type: "table",
    caption: "Top projects",
    headers: ["Project", "Deploys"],
    align: ["left", "right"],
    rows: Array.from({ length: rows }, (_, i) => [`${cell}-${i}`, String(i * 37)]),
  };
}

describe("renderCardElementPngs", () => {
  test("every chart type renders one PNG Telegram takes as a photo", async () => {
    for (const type of ["bar", "line", "area"] as const) {
      const pngs = await renderCardElementPngs({
        ...bar,
        chart: { ...bar.chart, type },
      } as ChartChild);
      expect(pngs).toHaveLength(1);
      expectTelegramPhoto(pngs[0] as Uint8Array);
    }
    const [png] = await renderCardElementPngs(pie);
    expectTelegramPhoto(png as Uint8Array);
    expect(pngSize(png as Uint8Array)).toEqual({ width: 1600, height: 920 });
  });

  test("a 100-row table goes in pages that each stay readable after Telegram's 2560 px resize", async () => {
    const pngs = await renderCardElementPngs(table(100));
    expect(pngs).toHaveLength(4);
    for (const png of pngs) {
      expectTelegramPhoto(png);
      expect(pngSize(png).height).toBeLessThanOrEqual(2560);
    }
  });

  test("a wide table is narrowed to the width budget and wraps instead of cutting cells", async () => {
    const cells = Array.from({ length: 20 }, (_, i) => `${i}-${"x".repeat(30)} end-${i}`);
    const wide: TableChild = {
      type: "table",
      headers: Array.from({ length: 20 }, (_, i) => `column-${i}`),
      rows: [cells],
    };
    const [png] = await renderCardElementPngs(wide);
    expectTelegramPhoto(png as Uint8Array);
    expect(pngSize(png as Uint8Array).width).toBeLessThanOrEqual(3700);
    const text = svgText(cardElementSvgs(wide));
    for (const cell of [...wide.headers, ...cells]) expect(text).toContain(cell.replace(/ /g, ""));
  });

  test("a long cell wraps, so two cells that differ only at the end give different images", async () => {
    const cell = (outcome: string): TableChild => ({
      type: "table",
      headers: ["Check"],
      rows: [[`${"a".repeat(40)} ${outcome}`]],
    });
    const [passed] = await renderCardElementPngs(cell("passed"));
    const [failed] = await renderCardElementPngs(cell("failed"));
    expect(Buffer.from(passed as Uint8Array).equals(Buffer.from(failed as Uint8Array))).toBe(false);
    expect(svgText(cardElementSvgs(cell("passed")))).toContain("passed");
    // Past 8 wrapped lines the table stays text rather than lose characters.
    const huge: TableChild = { type: "table", headers: ["Log"], rows: [["word ".repeat(80)]] };
    await expect(renderCardElementPngs(huge)).rejects.toThrow("lines");
    const { card, images } = await splitCardImages({ type: "card", children: [huge] });
    expect(images).toHaveLength(0);
    expect(card.children).toEqual([huge]);
  });

  test("a multi-series legend wraps inside the chart, every name whole", () => {
    const names = Array.from({ length: 5 }, (_, i) => `${"service-name-long"}-${i}x`);
    expect(names.every((name) => name.length === 20)).toBe(true);
    const chart: ChartChild = {
      type: "chart",
      title: "Latency",
      chart: {
        type: "line",
        categories: ["a", "b"],
        series: names.map((name) => ({
          name,
          data: [
            { label: "a", value: 1 },
            { label: "b", value: 2 },
          ],
        })),
      },
    };
    const [svg] = cardElementSvgs(chart);
    for (const name of names) {
      const at = svg?.svg.match(new RegExp(`<text x="([\\d.]+)"[^>]*>${name}</text>`));
      expect(at).not.toBeNull();
      // Space Mono is 0.612 em per character at 13 px; the plot ends 24 px from the 800 px edge.
      expect(Number(at?.[1]) + name.length * 13 * 0.612).toBeLessThanOrEqual(776);
    }
  });

  test("more series or pie segments than colours, or a 600-segment pie, stay text", async () => {
    const segments = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ label: `s${i}`, value: i + 1 }));
    const pieOf = (n: number): ChartChild => ({
      type: "chart",
      title: "Relay",
      chart: { type: "pie", segments: segments(n) },
    });
    const [twelve] = await renderCardElementPngs(pieOf(12));
    expectTelegramPhoto(twelve as Uint8Array);
    await expect(renderCardElementPngs(pieOf(13))).rejects.toThrow("segments");
    await expect(renderCardElementPngs(pieOf(600))).rejects.toThrow("segments");
    const series = Array.from({ length: 13 }, (_, i) => ({
      name: `s${i}`,
      data: [{ label: "a", value: i }],
    }));
    await expect(
      renderCardElementPngs({ ...bar, chart: { type: "bar", categories: ["a"], series } }),
    ).rejects.toThrow("series");
  });

  test("a long pie label widens the legend instead of being cut", () => {
    const label = "the-longest-segment-label-in-this-pie-chart-of-forty-five";
    const [svg] = cardElementSvgs({
      type: "chart",
      title: "Share",
      chart: {
        type: "pie",
        segments: [
          { label, value: 1 },
          { label: "b", value: 3 },
        ],
      },
    });
    expect(svg?.svg).toContain(`${label}  25.0%`);
    expect((svg?.width ?? 0) - 24).toBeGreaterThanOrEqual(496 + (label.length + 7) * 15 * 0.612);
  });

  test("text the bundled font cannot draw, or a table over the row cap, throws", async () => {
    await expect(renderCardElementPngs(table(2, "Київ"))).rejects.toThrow("font");
    await expect(renderCardElementPngs(table(101))).rejects.toThrow("rows");
  });
});

describe("splitCardImages", () => {
  test("rendered elements leave the card, in card order; one that fails stays as text", async () => {
    const cyrillic = { ...bar, title: "Деплої" };
    const card: CardElement = {
      type: "card",
      title: "Report",
      children: [
        { type: "text", content: "Weekly" },
        { type: "section", children: [pie, cyrillic] },
        table(3),
      ],
    };
    const { card: rest, images } = await splitCardImages(card);
    expect(images.map((image) => image.element)).toEqual([pie, table(3)]);
    expect(rest.children).toEqual([
      { type: "text", content: "Weekly" },
      { type: "section", children: [cyrillic] },
    ]);
  });

  test("elements past the card caps stay as text", async () => {
    const card: CardElement = {
      type: "card",
      children: [pie, pie, pie, table(1), table(1)],
    };
    const { card: rest, images } = await splitCardImages(card);
    expect(images).toHaveLength(3);
    expect(rest.children).toEqual([pie, table(1)]);
  });
});

describe("chart axis guard", () => {
  // Each case runs in a child process with a deadline, so a scale that never
  // finishes counting ticks fails the test instead of hanging the runner.
  test("values that break the axis scale stay text and return within the deadline", async () => {
    const values = {
      max: [Number.MAX_VALUE],
      min: [-Number.MAX_VALUE],
      both: [Number.MAX_VALUE, -Number.MAX_VALUE],
      tiny: [5e-324],
      fine: [0.01, 0.04],
    };
    const script = `
      import { renderCardElementPngs } from ${JSON.stringify(`${import.meta.dir}/../integrations/chat-sdk/card-images.ts`)};
      const out = {};
      for (const [name, data] of Object.entries(${JSON.stringify(values)})) {
        const chart = { type: "chart", title: name, chart: { type: "bar", categories: data.map((_, i) => "c" + i),
          series: [{ name: "v", data: data.map((value, i) => ({ label: "c" + i, value })) }] } };
        out[name] = await renderCardElementPngs(chart).then(() => "rendered", (e) => "text: " + e.message);
      }
      console.log(JSON.stringify(out));
    `;
    const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => child.kill(), 20_000);
    const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    clearTimeout(timer);
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({
      max: "text: values do not fit a chart axis",
      min: "text: values do not fit a chart axis",
      both: "text: values do not fit a chart axis",
      tiny: "text: values do not fit a chart axis",
      fine: "rendered",
    });
  }, 30_000);

  test("ticks below 1 keep their decimals", () => {
    const [svg] = cardElementSvgs({
      ...bar,
      chart: {
        type: "bar",
        categories: ["a", "b"],
        series: [
          {
            name: "v",
            data: [
              { label: "a", value: 0.01 },
              { label: "b", value: 0.04 },
            ],
          },
        ],
      },
    });
    for (const tick of ["0.01", "0.02", "0.03", "0.04"]) expect(svg?.svg).toContain(`>${tick}<`);
  });
});
