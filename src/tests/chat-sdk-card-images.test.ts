import { describe, expect, test } from "bun:test";
import type { CardElement } from "chat";
import {
  type ChartChild,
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

  test("a wide table is narrowed to the width budget", async () => {
    const wide: TableChild = {
      type: "table",
      headers: Array.from({ length: 20 }, (_, i) => `column-${i}`),
      rows: [Array.from({ length: 20 }, () => "x".repeat(200))],
    };
    const [png] = await renderCardElementPngs(wide);
    expectTelegramPhoto(png as Uint8Array);
    expect(pngSize(png as Uint8Array).width).toBeLessThanOrEqual(3700);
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
