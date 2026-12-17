/**
 * Chart and Table card elements drawn as PNG photos for Telegram, which shows
 * them only as ASCII text. The SVG is drawn by hand and rasterized by resvg's
 * WASM build, so the compiled API binary needs no native module or browser.
 */
import { initWasm, Resvg } from "@resvg/resvg-wasm";
import wasmPath from "@resvg/resvg-wasm/index_bg.wasm" with { type: "file" };
import type { CardChild, CardElement } from "chat";
import fontPath from "./fonts/space-mono-400.ttf" with { type: "file" };
import { TELEGRAM_PHOTO_LIMIT } from "./limits";

export type ChartChild = Extract<CardChild, { type: "chart" }>;
export type TableChild = Extract<CardChild, { type: "table" }>;

/** A rendered element and its PNG pages; the element is posted as text if the photos are refused. */
export interface CardImage {
  element: ChartChild | TableChild;
  pngs: Uint8Array[];
}

const FONT = "Space Mono";
/** Space Mono advance width per em: every glyph is 612/1000 wide. */
const CHAR_EM = 0.612;
const COLORS = [
  "#2563eb",
  "#f59e0b",
  "#10b981",
  "#ef4444",
  "#8b5cf6",
  "#06b6d4",
  "#ec4899",
  "#84cc16",
];
const INK = "#111827";
const MUTED = "#6b7280";
const GRID = "#e5e7eb";
/** The card caps of `UI_SPEC_CARD_LIMITS`; extra elements stay text. */
const MAX_CHARTS = 2;
const MAX_TABLES = 1;
const MAX_TABLE_ROWS = 100;
/** Telegram shrinks a photo to 2560 px on its long side, so a tall table goes out in pages. */
const TABLE_PAGE_ROWS = 25;
const MAX_CELL_CHARS = 40;
const MAX_TABLE_WIDTH = 1800;
/** Telegram refuses a photo whose width plus height exceeds 10000 px. */
const MAX_PHOTO_SIDES = 9000;
/** resvg's WASM memory grows to the largest pixmap and never shrinks. */
const MAX_PIXELS = 12_000_000;

// shortcut: one bundled Latin font, so text outside its glyphs (Cyrillic, CJK,
// emoji) keeps the text card; bundle a wider font if those cards are common.
const SUPPORTED_TEXT =
  /^[\x20-\x7e\xa0-\u017f\u2013\u2014\u2018-\u201e\u2020-\u2022\u2026\u2030\u20ac\u2190-\u2199\u2212]*$/;

let loaded: Promise<Uint8Array> | undefined;

/** Initialise resvg once. A failed init stays failed, and every card keeps its text. */
function loadRenderer(): Promise<Uint8Array> {
  loaded ??= (async () => {
    await initWasm(await Bun.file(wasmPath).arrayBuffer());
    return new Uint8Array(await Bun.file(fontPath).arrayBuffer());
  })();
  return loaded;
}

function clean(value: string): string {
  const text = value.replace(/\s+/g, " ").trim();
  if (!SUPPORTED_TEXT.test(text)) throw new Error("text outside the bundled font");
  return text;
}

function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fit(value: string, chars: number): string {
  return value.length <= chars ? value : `${value.slice(0, Math.max(1, chars - 1))}…`;
}

function label(x: number, y: number, value: string, size: number, extra = ""): string {
  const fill = extra.includes("fill=") ? "" : ` fill="${INK}"`;
  return `<text x="${x}" y="${y}" font-size="${size}"${fill} ${extra}>${esc(value)}</text>`;
}

const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

/** A 1, 2 or 5 step that splits `span` into about four intervals. */
function niceStep(span: number): number {
  const raw = span / 4;
  const pow = 10 ** Math.floor(Math.log10(raw));
  return ([1, 2, 5, 10].find((m) => m * pow >= raw) ?? 10) * pow;
}

function pieSvg(element: ChartChild, chart: Extract<ChartChild["chart"], { type: "pie" }>): Svg {
  const segments = chart.segments.map((s) => ({ label: clean(s.label), value: s.value }));
  const total = segments.reduce((sum, s) => sum + s.value, 0);
  const width = 800;
  const height = Math.max(460, 110 + segments.length * 28);
  const [cx, cy, r] = [250, 80 + (height - 80) / 2, 160];
  let angle = -Math.PI / 2;
  const parts = segments.map((segment, i) => {
    const color = COLORS[i % COLORS.length];
    const share = segment.value / total;
    const legendY = 104 + i * 28;
    const legend =
      `<rect x="470" y="${legendY - 13}" width="16" height="16" rx="3" fill="${color}"/>` +
      label(496, legendY, `${fit(segment.label, 20)}  ${(share * 100).toFixed(1)}%`, 15);
    if (share >= 0.9999) return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${color}"/>${legend}`;
    const start = angle;
    angle += share * 2 * Math.PI;
    const [x0, y0] = [cx + r * Math.cos(start), cy + r * Math.sin(start)];
    const [x1, y1] = [cx + r * Math.cos(angle), cy + r * Math.sin(angle)];
    const large = share > 0.5 ? 1 : 0;
    return `<path d="M${cx} ${cy}L${x0} ${y0}A${r} ${r} 0 ${large} 1 ${x1} ${y1}Z" fill="${color}" stroke="#fff" stroke-width="2"/>${legend}`;
  });
  return svgDoc(width, height, label(24, 40, fit(clean(element.title), 60), 20) + parts.join(""));
}

function seriesSvg(
  element: ChartChild,
  chart: Extract<ChartChild["chart"], { type: "bar" | "line" | "area" }>,
): Svg {
  const width = 800;
  const height = 460;
  const categories = chart.categories.map(clean);
  const series = chart.series.map((s) => ({
    name: clean(s.name),
    values: chart.categories.map((c) => s.data.find((p) => p.label === c)?.value ?? 0),
  }));
  const all = series.flatMap((s) => s.values);
  let lo = Math.min(0, ...all);
  let hi = Math.max(0, ...all);
  if (lo === hi) hi = lo + 1;
  const step = niceStep(hi - lo);
  lo = Math.floor(lo / step) * step;
  hi = Math.ceil(hi / step) * step;
  const ticks: number[] = [];
  for (let v = lo; v <= hi + step / 2; v += step) ticks.push(v);
  const xLabel = chart.xLabel ? clean(chart.xLabel) : "";
  const yLabel = chart.yLabel ? clean(chart.yLabel) : "";
  const tickChars = Math.max(...ticks.map((t) => compact.format(t).length));
  const left = 24 + (yLabel ? 24 : 0) + tickChars * 12 * CHAR_EM + 10;
  const right = width - 24;
  const top = series.length > 1 ? 96 : 72;
  const bottom = height - 40 - (xLabel ? 24 : 0);
  const y = (v: number) => bottom - ((v - lo) / (hi - lo)) * (bottom - top);
  const band = (right - left) / categories.length;
  const xMid = (i: number) => left + band * (i + 0.5);

  const out: string[] = [label(24, 40, fit(clean(element.title), 60), 20)];
  if (series.length > 1) {
    let lx = 24;
    for (const [i, s] of series.entries()) {
      const name = fit(s.name, 20);
      out.push(
        `<rect x="${lx}" y="58" width="14" height="14" rx="3" fill="${COLORS[i % COLORS.length]}"/>`,
      );
      out.push(label(lx + 20, 70, name, 13));
      lx += 20 + name.length * 13 * CHAR_EM + 20;
    }
  }
  for (const t of ticks) {
    out.push(`<line x1="${left}" x2="${right}" y1="${y(t)}" y2="${y(t)}" stroke="${GRID}"/>`);
    out.push(label(left - 8, y(t) + 4, compact.format(t), 12, `text-anchor="end" fill="${MUTED}"`));
  }
  // Show every k-th category so labels of at least 6 characters never overlap.
  const every = Math.max(1, Math.ceil((6 * 12 * CHAR_EM) / band));
  const labelChars = Math.max(1, Math.floor((band * every) / (12 * CHAR_EM)) - 1);
  for (const [i, c] of categories.entries()) {
    if (i % every) continue;
    out.push(
      label(xMid(i), bottom + 20, fit(c, labelChars), 12, `text-anchor="middle" fill="${MUTED}"`),
    );
  }
  if (xLabel)
    out.push(label((left + right) / 2, height - 16, fit(xLabel, 60), 13, `text-anchor="middle"`));
  if (yLabel) {
    const my = (top + bottom) / 2;
    out.push(
      label(30, my, fit(yLabel, 40), 13, `text-anchor="middle" transform="rotate(-90 30 ${my})"`),
    );
  }
  for (const [si, s] of series.entries()) {
    const color = COLORS[si % COLORS.length];
    if (chart.type === "bar") {
      const barW = (band * 0.7) / series.length;
      for (const [i, v] of s.values.entries()) {
        const x = left + band * i + band * 0.15 + barW * si;
        const [y0, y1] = [y(0), y(v)];
        out.push(
          `<rect x="${x}" y="${Math.min(y0, y1)}" width="${Math.max(1, barW - 1)}" height="${Math.abs(y1 - y0)}" fill="${color}"/>`,
        );
      }
      continue;
    }
    const points = s.values.map((v, i) => `${xMid(i)},${y(v)}`).join(" ");
    if (chart.type === "area") {
      out.push(
        `<polygon points="${xMid(0)},${y(0)} ${points} ${xMid(s.values.length - 1)},${y(0)}" fill="${color}" fill-opacity="0.25"/>`,
      );
    }
    out.push(`<polyline points="${points}" fill="none" stroke="${color}" stroke-width="2.5"/>`);
    if (chart.type === "line" && categories.length <= 31) {
      for (const [i, v] of s.values.entries())
        out.push(`<circle cx="${xMid(i)}" cy="${y(v)}" r="3.5" fill="${color}"/>`);
    }
  }
  out.push(`<line x1="${left}" x2="${right}" y1="${y(0)}" y2="${y(0)}" stroke="${MUTED}"/>`);
  return svgDoc(width, height, out.join(""));
}

function tableSvgs(element: TableChild): Svg[] {
  if (element.rows.length > MAX_TABLE_ROWS) throw new Error(`more than ${MAX_TABLE_ROWS} rows`);
  const size = 14;
  const charW = size * CHAR_EM;
  const padX = 12;
  const rowH = 28;
  const columns = element.headers.length;
  const header = element.headers.map(clean);
  const rows = element.rows.map((row) => header.map((_, i) => clean(row[i] ?? "")));
  const caption = element.caption ? clean(element.caption) : "";
  const chars = header.map((h, i) =>
    Math.min(MAX_CELL_CHARS, Math.max(3, h.length, ...rows.map((r) => r[i]?.length ?? 0))),
  );
  // Narrow the widest column until the table fits the width budget.
  const budget = Math.floor((MAX_TABLE_WIDTH - 48 - columns * 2 * padX) / charW);
  while (chars.reduce((a, b) => a + b, 0) > budget && Math.max(...chars) > 3) {
    const widest = chars.indexOf(Math.max(...chars));
    chars[widest] = (chars[widest] ?? 4) - 1;
  }
  const colW = chars.map((c) => c * charW + 2 * padX);
  const tableW = colW.reduce((a, b) => a + b, 0);
  const width = Math.max(320, tableW + 48);
  const pageSvg = (title: string, lines: string[][]): Svg => {
    const top = title ? 56 : 24;
    const height = top + lines.length * rowH + 24;
    const out: string[] = [];
    if (title)
      out.push(
        label(24, 36, fit(title, Math.floor((width - 48) / charW)), size, `fill="${MUTED}"`),
      );
    out.push(`<rect x="24" y="${top}" width="${tableW}" height="${rowH}" fill="#f3f4f6"/>`);
    for (const [r, row] of lines.entries()) {
      const rowY = top + r * rowH;
      if (r > 0 && r % 2 === 0)
        out.push(`<rect x="24" y="${rowY}" width="${tableW}" height="${rowH}" fill="#f9fafb"/>`);
      let x = 24;
      for (const [i, cell] of row.entries()) {
        const w = colW[i] ?? 0;
        const align = element.align?.[i] ?? "left";
        const [tx, anchor] =
          align === "right"
            ? [x + w - padX, "end"]
            : align === "center"
              ? [x + w / 2, "middle"]
              : [x + padX, "start"];
        out.push(
          label(
            tx,
            rowY + 19,
            fit(cell, chars[i] ?? MAX_CELL_CHARS),
            size,
            `text-anchor="${anchor}"${r === 0 ? ` fill="${MUTED}"` : ""}`,
          ),
        );
        x += w;
      }
      out.push(
        `<line x1="24" x2="${24 + tableW}" y1="${rowY + rowH}" y2="${rowY + rowH}" stroke="${GRID}"/>`,
      );
    }
    return svgDoc(width, height, out.join(""));
  };
  const pages = Math.max(1, Math.ceil(rows.length / TABLE_PAGE_ROWS));
  return Array.from({ length: pages }, (_, page) => {
    const title = [caption, pages > 1 ? `(${page + 1}/${pages})` : ""].filter(Boolean).join(" ");
    const pageRows = rows.slice(page * TABLE_PAGE_ROWS, (page + 1) * TABLE_PAGE_ROWS);
    return pageSvg(title, [header, ...pageRows]);
  });
}

type Svg = { svg: string; width: number; height: number };

function svgDoc(width: number, height: number, body: string): Svg {
  return {
    width,
    height,
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="${FONT}"><rect width="100%" height="100%" fill="#fff"/>${body}</svg>`,
  };
}

/**
 * One Chart or Table as PNGs (one per table page), drawn at 2x where Telegram's
 * photo limits allow. Throws when the text needs glyphs the font lacks, the
 * table is over the row cap, or a PNG would not go out as a Telegram photo.
 */
export async function renderCardElementPngs(
  element: ChartChild | TableChild,
): Promise<Uint8Array[]> {
  const font = await loadRenderer();
  const svgs =
    element.type === "table"
      ? tableSvgs(element)
      : [
          element.chart.type === "pie"
            ? pieSvg(element, element.chart)
            : seriesSvg(element, element.chart),
        ];
  return svgs.map((svg) => rasterize(svg, font));
}

function rasterize({ svg, width: w, height: h }: Svg, font: Uint8Array): Uint8Array {
  const scale = Math.min(2, MAX_PHOTO_SIDES / (w + h), Math.sqrt(MAX_PIXELS / (w * h)));
  const resvg = new Resvg(svg, {
    font: { fontBuffers: [font], defaultFontFamily: FONT },
    fitTo: { mode: "zoom", value: scale },
  });
  const image = resvg.render();
  const png = image.asPng();
  image.free();
  resvg.free();
  if (png.byteLength > TELEGRAM_PHOTO_LIMIT) throw new Error("PNG over the Telegram photo limit");
  return png;
}

/**
 * The card without the Charts and Tables that rendered, and their PNGs in card
 * order. An element that fails to render, or is over the card caps, stays in
 * the card as text.
 */
export async function splitCardImages(
  card: CardElement,
): Promise<{ card: CardElement; images: CardImage[] }> {
  const images: CardImage[] = [];
  let charts = 0;
  let tables = 0;
  const walk = async (children: CardChild[]): Promise<CardChild[]> => {
    const kept: CardChild[] = [];
    for (const child of children) {
      if (child.type === "section") {
        kept.push({ ...child, children: await walk(child.children) });
        continue;
      }
      const isChart = child.type === "chart" && charts < MAX_CHARTS;
      const isTable = child.type === "table" && tables < MAX_TABLES;
      if (!isChart && !isTable) {
        kept.push(child);
        continue;
      }
      try {
        const element = child as ChartChild | TableChild;
        images.push({ element, pngs: await renderCardElementPngs(element) });
        if (isChart) charts += 1;
        else tables += 1;
      } catch (error) {
        console.warn(
          `[chat-sdk] ${child.type} kept as text: ${error instanceof Error ? error.message : String(error)}`,
        );
        kept.push(child);
      }
    }
    return kept;
  };
  const children = await walk(card.children);
  return { card: { ...card, children }, images };
}
