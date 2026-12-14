/* ============================================================
   Release-2 Open Graph card: matches the agent-swarm.dev /api/og
   card (agent-swarm-landing src/lib/og/yolo-card.tsx) at 1200x630.

   Text column on the left, jelly Lead mascot on the right, and
   the honeycomb behind both (dimmed under the copy, full strength
   around the mascot). Two tones:
   - amber: homepage hero / GitHub repo social preview
   - dark: dashboard card (zinc-950 with amber cells)

   Satori cannot read CSS custom properties, OKLCH, or Google
   Fonts, so tokens are sRGB hex values and fonts ship in ./fonts.
   ============================================================ */

export const OG_SIZE = { width: 1200, height: 630 } as const;

const W = OG_SIZE.width;
const H = OG_SIZE.height;
const R = 46;

export const OG_STYLES = ["amber", "dark"] as const;
export type OgStyle = (typeof OG_STYLES)[number];

const TONES = {
  amber: {
    bg: "#FFB900", // amber-400
    cell: "24, 24, 27",
    fill: [0.02, 0.07] as const,
    stroke: 0.07,
    ink: "#09090B",
    accent: "#09090B",
    body: "rgba(9, 9, 11, 0.78)",
    meta: "rgba(9, 9, 11, 0.7)",
    chipBg: "#09090B",
    chipInk: "#FFFFFF",
  },
  dark: {
    bg: "#09090B", // zinc-950
    cell: "245, 158, 11",
    fill: [0.03, 0.1] as const,
    stroke: 0.1,
    ink: "#FFFFFF",
    accent: "#FFD230", // amber-300
    body: "#D4D4D8", // zinc-300
    meta: "#9F9FA9", // zinc-400
    chipBg: "#FFFFFF",
    chipInk: "#09090B",
  },
} as const;

export const SANS = "Space Grotesk";
export const MONO = "Space Mono";

export type OgText = {
  eyebrow?: string;
  /** First headline line in the primary ink color. */
  lead: string;
  /** Second headline line in the accent color. */
  accent: string;
  subtitle: string;
  footnote: string;
};

function hash(col: number, row: number) {
  let h = Math.imul(col, 0x9e3779b1) ^ Math.imul(row, 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b);
  return ((h ^ (h >>> 16)) >>> 0) / 0x100000000;
}

/** Flat-top hexagon, matching the landing site honeycomb lattice. */
function hex(cx: number, cy: number, r: number) {
  const h = 0.866 * r;
  return `${cx + r},${cy} ${cx + r / 2},${cy - h} ${cx - r / 2},${cy - h} ${cx - r},${cy} ${cx - r / 2},${cy + h} ${cx + r / 2},${cy + h}`;
}

/** 0.35 under the text column, rising smoothly to 1 around the mascot. */
function dim(x: number) {
  const t = Math.min(1, Math.max(0, (x - 640) / 260));
  return 0.35 + 0.65 * t * t * (3 - 2 * t);
}

function Cells({ style }: { style: OgStyle }) {
  const tone = TONES[style];
  const colStep = R * 1.5;
  const rowStep = Math.sqrt(3) * R;
  const cells: { points: string; fill: number; stroke: number }[] = [];
  for (let col = -1; col * colStep < W + R; col++) {
    for (let row = -1; row * rowStep < H + R; row++) {
      const cx = col * colStep;
      const cy = row * rowStep + (col % 2 ? rowStep / 2 : 0);
      const k = dim(cx);
      const [low, high] = tone.fill;
      cells.push({
        points: hex(cx, cy, R),
        fill: (low + hash(col + 7, row + 3) * high) * k,
        stroke: tone.stroke * k,
      });
    }
  }
  return (
    // biome-ignore lint/a11y/noSvgWithoutTitle: decorative, and Satori would paint a <title> as text.
    <svg
      width={W}
      height={H}
      viewBox={`0 0 ${W} ${H}`}
      style={{ position: "absolute", top: 0, left: 0 }}
    >
      {cells.map((c, i) => (
        <polygon
          key={i}
          points={c.points}
          fill={`rgb(${tone.cell})`}
          fillOpacity={c.fill}
          stroke={`rgb(${tone.cell})`}
          strokeOpacity={c.stroke}
          strokeWidth={1.5}
        />
      ))}
    </svg>
  );
}

/** Header pill: logo and brand name, dark on amber or white on dark. */
function BrandChip({ style, logo }: { style: OgStyle; logo: string }) {
  const tone = TONES[style];
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 10,
        padding: "9px 20px 9px 12px",
        borderRadius: 999,
        backgroundColor: tone.chipBg,
        color: tone.chipInk,
        fontSize: 22,
        fontWeight: 500,
        letterSpacing: "-0.01em",
      }}
    >
      <img src={logo} alt="" width={30} height={30} />
      Agent Swarm
    </div>
  );
}

export function SwarmOgCard({
  text,
  style,
  logo,
  mascot,
}: {
  text: OgText;
  style: OgStyle;
  logo: string;
  mascot?: string;
}) {
  const tone = TONES[style];
  const longest = Math.max(text.lead.length, text.accent.length);
  const size = longest <= 15 ? 74 : longest <= 18 ? 68 : longest <= 22 ? 62 : 56;

  return (
    <div
      style={{
        width: W,
        height: H,
        display: "flex",
        position: "relative",
        backgroundColor: tone.bg,
        fontFamily: SANS,
      }}
    >
      <Cells style={style} />
      {mascot ? (
        <img
          src={mascot}
          alt=""
          width={560}
          height={560}
          style={{ position: "absolute", right: -6, bottom: -24 }}
        />
      ) : null}

      <div
        style={{
          position: "relative",
          width: 680,
          height: H,
          boxSizing: "border-box",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          padding: "52px 0 48px 64px",
        }}
      >
        <div style={{ display: "flex" }}>
          <BrandChip style={style} logo={logo} />
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
          {text.eyebrow ? (
            <span
              style={{
                fontFamily: MONO,
                fontSize: 18,
                letterSpacing: "0.14em",
                textTransform: "uppercase",
                color: tone.meta,
              }}
            >
              {text.eyebrow}
            </span>
          ) : null}
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              fontWeight: 500,
              fontSize: size,
              lineHeight: 1.02,
              letterSpacing: "-0.04em",
              color: tone.ink,
            }}
          >
            <span>{text.lead}</span>
            <span style={{ color: tone.accent }}>{text.accent}</span>
          </div>
          <div
            style={{
              display: "flex",
              maxWidth: 590,
              fontSize: 23,
              lineHeight: 1.4,
              color: tone.body,
            }}
          >
            {text.subtitle}
          </div>
        </div>

        <span
          style={{
            fontFamily: MONO,
            fontSize: 16,
            letterSpacing: "0.12em",
            textTransform: "uppercase",
            color: tone.meta,
          }}
        >
          {text.footnote}
        </span>
      </div>
    </div>
  );
}
