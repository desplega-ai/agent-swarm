/**
 * Chart and Table card elements drawn as PNG photos for Telegram, which shows
 * them only as ASCII text. The SVG is drawn by hand and rasterized by resvg's
 * WASM build, so the compiled API binary needs no native module or browser.
 */
import { initWasm, Resvg } from "@resvg/resvg-wasm";
import wasmPath from "@resvg/resvg-wasm/index_bg.wasm" with { type: "file" };
import type { CardChild, CardElement } from "chat";
import fontPath from "./fonts/space-mono-400.ttf" with { type: "file" };
// The OFL asks that the font ship with its copyright and license. A text import
// inlines it, so the compiled binaries carry it readable next to the font.
import fontLicense from "./fonts/spacemono-OFL.txt" with { type: "text" };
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
  "#78350f",
  "#1e3a8a",
  "#9ca3af",
  "#14532d",
];
const INK = "#111827";
const MUTED = "#6b7280";
const GRID = "#e5e7eb";
/** The card caps of `UI_SPEC_CARD_LIMITS`; extra elements stay text. */
const MAX_CHARTS = 2;
const MAX_TABLES = 1;
const MAX_TABLE_ROWS = 100;
/** A colour per series or pie segment; a chart with more stays text. */
const MAX_SERIES = COLORS.length;
/** Telegram shrinks a photo to 2560 px on its long side, so a tall table goes out in pages. */
const TABLE_PAGE_ROWS = 25;
/** Page height before the 2x zoom, so a page stays under 2560 px. */
const TABLE_PAGE_HEIGHT = 1250;
/** Two charts plus the table pages fill one 10-photo media group. */
const MAX_TABLE_PAGES = 8;
/** A column wraps past this width; a narrowed one never drops below the minimum. */
const MAX_CELL_CHARS = 40;
const MIN_CELL_CHARS = 6;
/** A cell that wraps to more lines keeps the table as text. */
const MAX_CELL_LINES = 8;
const MAX_TABLE_WIDTH = 1800;
/** A chart axis with more ticks is a broken scale, not a chart. */
const MAX_TICKS = 12;
/** Telegram refuses a photo whose width plus height exceeds 10000 px. */
const MAX_PHOTO_SIDES = 9000;
/** Telegram refuses a photo whose sides differ by more than 20 times. */
const MAX_PHOTO_RATIO = 20;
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
    if (!fontLicense.includes("SIL OPEN FONT LICENSE")) throw new Error("font license missing");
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

/** `value` unchanged; one that does not fit in `chars` keeps the element as text. */
function whole(value: string, chars: number): string {
  if (value.length > chars) throw new Error(`text longer than ${Math.floor(chars)} characters`);
  return value;
}

/** `value` in lines of at most `chars` characters, broken at spaces where it can be. */
export function wrap(value: string, chars: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of value.split(" ")) {
    const joined = line ? `${line} ${word}` : word;
    if (joined.length <= chars) {
      line = joined;
      continue;
    }
    if (line) lines.push(line);
    let rest = word;
    for (; rest.length > chars; rest = rest.slice(chars)) lines.push(rest.slice(0, chars));
    line = rest;
  }
  lines.push(line);
  return lines;
}

function finite(value: number): number {
  if (!Number.isFinite(value)) throw new Error("value is not a finite number");
  return value;
}

function label(x: number, y: number, value: string, size: number, extra = ""): string {
  const fill = extra.includes("fill=") ? "" : ` fill="${INK}"`;
  return `<text x="${x}" y="${y}" font-size="${size}"${fill} ${extra}>${esc(value)}</text>`;
}

const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

/** A tick label; below a step of 1 the compact format would round every tick to 0. */
function tickLabel(value: number, step: number): string {
  return step >= 1 ? compact.format(value) : String(Number(value.toPrecision(6)));
}

/** A 1, 2 or 5 step that splits `span` into about four intervals. */
function niceStep(span: number): number {
  const raw = span / 4;
  const pow = 10 ** Math.floor(Math.log10(raw));
  return ([1, 2, 5, 10].find((m) => m * pow >= raw) ?? 10) * pow;
}

/**
 * The axis range rounded out to whole steps, and its ticks. Throws when the
 * range does not split into a few finite steps: a value near Number.MAX_VALUE
 * rounds the bound to Infinity, and a span below the smallest double gives a
 * zero step, and either would never finish counting ticks.
 */
export function axisTicks(values: number[]): { lo: number; hi: number; ticks: number[] } {
  let lo = Math.min(0, ...values);
  let hi = Math.max(0, ...values);
  if (lo === hi) hi = lo + 1;
  const step = niceStep(hi - lo);
  lo = Math.floor(lo / step) * step;
  hi = Math.ceil(hi / step) * step;
  const count = Math.round((hi - lo) / step);
  if (![lo, hi, step, count].every(Number.isFinite) || step <= 0 || hi <= lo || count > MAX_TICKS) {
    throw new Error("values do not fit a chart axis");
  }
  const ticks = Array.from({ length: count + 1 }, (_, i) => lo + i * step);
  return { lo, hi, ticks: ticks.map((t) => (Math.abs(t) < step / 1e6 ? 0 : t)) };
}

function pieSvg(element: ChartChild, chart: Extract<ChartChild["chart"], { type: "pie" }>): Svg {
  if (chart.segments.length === 0 || chart.segments.length > MAX_SERIES) {
    throw new Error(`pie needs 1 to ${MAX_SERIES} segments`);
  }
  const segments = chart.segments.map((s) => ({
    label: whole(clean(s.label), 60),
    value: finite(s.value),
  }));
  if (segments.some((s) => s.value < 0)) throw new Error("pie segment below zero");
  const total = segments.reduce((sum, s) => sum + s.value, 0);
  if (!Number.isFinite(total) || total <= 0) throw new Error("pie total is not a positive number");
  // The legend column grows to the longest label, so no label is cut.
  const legendChars = Math.max(...segments.map((s) => s.label.length)) + "  100.0%".length;
  const width = Math.ceil(Math.max(800, 496 + legendChars * 15 * CHAR_EM + 24));
  const height = Math.max(460, 110 + segments.length * 28);
  const [cx, cy, r] = [250, 80 + (height - 80) / 2, 160];
  let angle = -Math.PI / 2;
  const parts = segments.map((segment, i) => {
    const color = COLORS[i % COLORS.length];
    const share = segment.value / total;
    const legendY = 104 + i * 28;
    const legend =
      `<rect x="470" y="${legendY - 13}" width="16" height="16" rx="3" fill="${color}"/>` +
      label(496, legendY, `${segment.label}  ${(share * 100).toFixed(1)}%`, 15);
    if (share >= 0.9999) return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${color}"/>${legend}`;
    const start = angle;
    angle += share * 2 * Math.PI;
    const [x0, y0] = [cx + r * Math.cos(start), cy + r * Math.sin(start)];
    const [x1, y1] = [cx + r * Math.cos(angle), cy + r * Math.sin(angle)];
    const large = share > 0.5 ? 1 : 0;
    return `<path d="M${cx} ${cy}L${x0} ${y0}A${r} ${r} 0 ${large} 1 ${x1} ${y1}Z" fill="${color}" stroke="#fff" stroke-width="2"/>${legend}`;
  });
  return svgDoc(width, height, label(24, 40, whole(clean(element.title), 60), 20) + parts.join(""));
}

function seriesSvg(
  element: ChartChild,
  chart: Extract<ChartChild["chart"], { type: "bar" | "line" | "area" }>,
): Svg {
  const width = 800;
  const height = 460;
  if (chart.series.length === 0 || chart.series.length > MAX_SERIES) {
    throw new Error(`chart needs 1 to ${MAX_SERIES} series`);
  }
  if (chart.categories.length === 0) throw new Error("chart has no categories");
  const categories = chart.categories.map(clean);
  const series = chart.series.map((s) => ({
    name: clean(s.name),
    values: chart.categories.map((c) => finite(s.data.find((p) => p.label === c)?.value ?? 0)),
  }));
  const { lo, hi, ticks } = axisTicks(series.flatMap((s) => s.values));
  const step = (ticks[1] ?? hi) - (ticks[0] ?? lo);
  const xLabel = chart.xLabel ? whole(clean(chart.xLabel), 60) : "";
  const yLabel = chart.yLabel ? clean(chart.yLabel) : "";
  const tickChars = Math.max(...ticks.map((t) => tickLabel(t, step).length));
  const left = 24 + (yLabel ? 24 : 0) + tickChars * 12 * CHAR_EM + 10;
  const right = width - 24;
  if (right - left < 200) throw new Error("tick labels leave no room for the chart");
  // The legend wraps onto more rows instead of running off the right edge.
  const legend: { x: number; y: number; name: string; color: string }[] = [];
  if (series.length > 1) {
    let [lx, ly] = [24, 70];
    for (const [i, s] of series.entries()) {
      const entry = 20 + s.name.length * 13 * CHAR_EM;
      if (24 + entry > right) throw new Error("series name wider than the chart");
      if (lx + entry > right) [lx, ly] = [24, ly + 22];
      legend.push({ x: lx, y: ly, name: s.name, color: COLORS[i % COLORS.length] ?? INK });
      lx += entry + 20;
    }
  }
  const top = (legend.at(-1)?.y ?? 46) + 26;
  const bottom = height - 40 - (xLabel ? 24 : 0);
  if (yLabel) whole(yLabel, (bottom - top) / (13 * CHAR_EM));
  const y = (v: number) => bottom - ((v - lo) / (hi - lo)) * (bottom - top);
  const band = (right - left) / categories.length;
  const xMid = (i: number) => left + band * (i + 0.5);

  const out: string[] = [label(24, 40, whole(clean(element.title), 60), 20)];
  for (const entry of legend) {
    out.push(
      `<rect x="${entry.x}" y="${entry.y - 12}" width="14" height="14" rx="3" fill="${entry.color}"/>`,
    );
    out.push(label(entry.x + 20, entry.y, entry.name, 13));
  }
  for (const t of ticks) {
    out.push(`<line x1="${left}" x2="${right}" y1="${y(t)}" y2="${y(t)}" stroke="${GRID}"/>`);
    out.push(
      label(left - 8, y(t) + 4, tickLabel(t, step), 12, `text-anchor="end" fill="${MUTED}"`),
    );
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
  if (xLabel) out.push(label((left + right) / 2, height - 16, xLabel, 13, `text-anchor="middle"`));
  if (yLabel) {
    const my = (top + bottom) / 2;
    out.push(label(30, my, yLabel, 13, `text-anchor="middle" transform="rotate(-90 30 ${my})"`));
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

/**
 * The table in pages of at most 25 rows. A long cell wraps inside its column
 * instead of being cut, so the image keeps every character the text had.
 * Throws when a cell would wrap past 8 lines, the columns cannot fit at their
 * minimum width, or the pages would not fit one media group.
 */
function tableSvgs(element: TableChild): Svg[] {
  if (element.rows.length > MAX_TABLE_ROWS) throw new Error(`more than ${MAX_TABLE_ROWS} rows`);
  const size = 14;
  const charW = size * CHAR_EM;
  const padX = 12;
  const lineH = 18;
  const columns = element.headers.length;
  const header = element.headers.map(clean);
  const rows = element.rows.map((row) => header.map((_, i) => clean(row[i] ?? "")));
  const caption = element.caption ? clean(element.caption) : "";
  const chars = header.map((h, i) =>
    Math.min(MAX_CELL_CHARS, Math.max(3, h.length, ...rows.map((r) => r[i]?.length ?? 0))),
  );
  // Narrow the widest column until the table fits the width budget; its cells wrap.
  const budget = Math.floor((MAX_TABLE_WIDTH - 48 - columns * 2 * padX) / charW);
  while (chars.reduce((a, b) => a + b, 0) > budget && Math.max(...chars) > MIN_CELL_CHARS) {
    const widest = chars.indexOf(Math.max(...chars));
    chars[widest] = (chars[widest] ?? MIN_CELL_CHARS + 1) - 1;
  }
  if (chars.reduce((a, b) => a + b, 0) > budget) throw new Error("too many columns to fit");
  const wrapRow = (row: string[]) => {
    const cells = row.map((cell, i) => wrap(cell, chars[i] ?? MAX_CELL_CHARS));
    const lines = Math.max(1, ...cells.map((cell) => cell.length));
    if (lines > MAX_CELL_LINES) throw new Error(`a cell wraps past ${MAX_CELL_LINES} lines`);
    return { cells, height: 10 + lines * lineH };
  };
  const head = wrapRow(header);
  const body = rows.map(wrapRow);
  const colW = chars.map((c) => c * charW + 2 * padX);
  const tableW = colW.reduce((a, b) => a + b, 0);
  const width = Math.max(320, tableW + 48);
  const titleChars = Math.floor((width - 48) / charW);
  // Pages are cut with room for the caption and the widest page marker.
  const titleLines = wrap(`${caption} (9/9)`.trim(), titleChars).length;
  if (titleLines > 3) throw new Error("caption longer than 3 lines");
  const titledTop = 36 + (titleLines - 1) * lineH + 20;
  const pages: (typeof body)[] = [[]];
  let used = titledTop + head.height + 24;
  for (const row of body) {
    const page = pages.at(-1) ?? [];
    if (
      page.length === TABLE_PAGE_ROWS ||
      (page.length > 0 && used + row.height > TABLE_PAGE_HEIGHT)
    ) {
      pages.push([row]);
      used = titledTop + head.height + 24 + row.height;
    } else {
      page.push(row);
      used += row.height;
    }
  }
  if (pages.length > MAX_TABLE_PAGES) throw new Error(`more than ${MAX_TABLE_PAGES} pages`);
  const top = caption || pages.length > 1 ? titledTop : 24;

  const pageSvg = (title: string, lines: (typeof body)[number][]): Svg => {
    const height = top + lines.reduce((sum, row) => sum + row.height, 0) + 24;
    const out: string[] = [];
    for (const [i, line] of (title ? wrap(title, titleChars) : []).entries()) {
      out.push(label(24, 36 + i * lineH, line, size, `fill="${MUTED}"`));
    }
    out.push(`<rect x="24" y="${top}" width="${tableW}" height="${head.height}" fill="#f3f4f6"/>`);
    let rowY = top;
    for (const [r, row] of lines.entries()) {
      if (r > 0 && r % 2 === 0)
        out.push(
          `<rect x="24" y="${rowY}" width="${tableW}" height="${row.height}" fill="#f9fafb"/>`,
        );
      let x = 24;
      for (const [i, cell] of row.cells.entries()) {
        const w = colW[i] ?? 0;
        const align = element.align?.[i] ?? "left";
        const [tx, anchor] =
          align === "right"
            ? [x + w - padX, "end"]
            : align === "center"
              ? [x + w / 2, "middle"]
              : [x + padX, "start"];
        for (const [l, text] of cell.entries()) {
          out.push(
            label(
              tx,
              rowY + 19 + l * lineH,
              text,
              size,
              `text-anchor="${anchor}"${r === 0 ? ` fill="${MUTED}"` : ""}`,
            ),
          );
        }
        x += w;
      }
      rowY += row.height;
      out.push(`<line x1="24" x2="${24 + tableW}" y1="${rowY}" y2="${rowY}" stroke="${GRID}"/>`);
    }
    return svgDoc(width, height, out.join(""));
  };
  return pages.map((pageRows, page) => {
    const marker = pages.length > 1 ? `(${page + 1}/${pages.length})` : "";
    return pageSvg([caption, marker].filter(Boolean).join(" "), [head, ...pageRows]);
  });
}

export type Svg = { svg: string; width: number; height: number };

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
  return cardElementSvgs(element).map((svg) => rasterize(svg, font));
}

/** The SVG pages of one Chart or Table; throws where the PNG would. */
export function cardElementSvgs(element: ChartChild | TableChild): Svg[] {
  if (element.type === "table") return tableSvgs(element);
  return [
    element.chart.type === "pie"
      ? pieSvg(element, element.chart)
      : seriesSvg(element, element.chart),
  ];
}

function rasterize({ svg, width: w, height: h }: Svg, font: Uint8Array): Uint8Array {
  if (!(w > 0 && h > 0) || Math.max(w, h) / Math.min(w, h) > MAX_PHOTO_RATIO) {
    throw new Error(`a ${w}x${h} image is not a Telegram photo`);
  }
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
