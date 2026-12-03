/**
 * Generated textures for Swarm Wrapped: film grain for the stage, and paper
 * grain, fold creases, uneven light and patchy ink for the receipt.
 *
 * They are canvas PNGs as data URLs, not SVG filters: the PNG export
 * (`modern-screenshot`) keeps a data-URL background or mask, and an SVG
 * filter can drop out of it. A seeded random keeps every texture the same on
 * every render, so the preview and the exported image match.
 */

type Rgb = readonly [number, number, number];

const INK: Rgb = [20, 18, 24];
const LIGHT: Rgb = [255, 253, 246];

function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function canvas(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] | null {
  if (typeof document === "undefined") return null;
  const el = document.createElement("canvas");
  el.width = w;
  el.height = h;
  const ctx = el.getContext("2d");
  return ctx ? [el, ctx] : null;
}

function rgba([r, g, b]: Rgb, a: number): string {
  return `rgba(${r},${g},${b},${a})`;
}

const cache = new Map<string, string>();

function memo(key: string, make: () => string | null): string | null {
  const hit = cache.get(key);
  if (hit) return hit;
  const url = make();
  if (url) cache.set(key, url);
  return url;
}

/** Fine monochrome noise: dark and light specks on transparent, tiles seamlessly. */
export function grainTexture(): string | null {
  return memo("grain", () => {
    const made = canvas(160, 160);
    if (!made) return null;
    const [el, ctx] = made;
    const img = ctx.createImageData(160, 160);
    const rnd = seeded(7);
    for (let i = 0; i < img.data.length; i += 4) {
      const r = rnd();
      const dark = r < 0.5;
      const k = dark ? (0.5 - r) * 2 : (r - 0.5) * 2;
      const [cr, cg, cb] = dark ? INK : LIGHT;
      img.data[i] = cr;
      img.data[i + 1] = cg;
      img.data[i + 2] = cb;
      img.data[i + 3] = Math.round(k * k * (dark ? 255 * 0.2 : 255 * 0.14));
    }
    ctx.putImageData(img, 0, 0);
    return el.toDataURL("image/png");
  });
}

/** Paper fibres: short faint strokes at random angles, tiles seamlessly enough at this density. */
export function fiberTexture(): string | null {
  return memo("fiber", () => {
    const made = canvas(256, 256);
    if (!made) return null;
    const [el, ctx] = made;
    const rnd = seeded(31);
    ctx.lineCap = "round";
    for (let i = 0; i < 260; i++) {
      const x = rnd() * 256;
      const y = rnd() * 256;
      const len = 4 + rnd() * 14;
      const a = rnd() * Math.PI;
      ctx.strokeStyle = rnd() < 0.55 ? rgba(INK, 0.05 + rnd() * 0.05) : rgba(LIGHT, 0.25);
      ctx.lineWidth = 0.6 + rnd() * 0.6;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.quadraticCurveTo(
        x + Math.cos(a) * len * 0.5 + (rnd() - 0.5) * 4,
        y + Math.sin(a) * len * 0.5 + (rnd() - 0.5) * 4,
        x + Math.cos(a) * len,
        y + Math.sin(a) * len,
      );
      ctx.stroke();
    }
    return el.toDataURL("image/png");
  });
}

/**
 * The light on one sheet: soft mottling, a brighter corner, darker edges, and
 * fold creases (a soft shadow band with a bright ridge), with the panels
 * between the folds a little lighter or darker, like the folded receipt in
 * the reference photo. Stretched over the whole sheet, not tiled.
 */
export function paperLightTexture(): string | null {
  return memo("paper-light", () => {
    const W = 344;
    const H = 600;
    const made = canvas(W, H);
    if (!made) return null;
    const [el, ctx] = made;
    const rnd = seeded(1203);

    // Mottling: a coarse noise field, smoothed by drawing it large.
    const coarse = canvas(22, 38);
    if (coarse) {
      const [cel, cctx] = coarse;
      const img = cctx.createImageData(22, 38);
      for (let i = 0; i < img.data.length; i += 4) {
        const r = rnd();
        const [cr, cg, cb] = r < 0.5 ? INK : LIGHT;
        img.data[i] = cr;
        img.data[i + 1] = cg;
        img.data[i + 2] = cb;
        img.data[i + 3] = Math.round(Math.abs(r - 0.5) * 2 * 255 * (r < 0.5 ? 0.07 : 0.16));
      }
      cctx.putImageData(img, 0, 0);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(cel, 0, 0, W, H);
    }

    // Fold lines: y fractions, each with a small tilt.
    const folds = [0.24, 0.51, 0.77].map((f) => ({
      y: f * H + (rnd() - 0.5) * 10,
      tilt: (rnd() - 0.5) * 9,
    }));

    // Panels between folds: alternate a faint shade, like folded paper under one lamp.
    let top = 0;
    folds.forEach((fold, i) => {
      ctx.fillStyle = i % 2 ? rgba(LIGHT, 0.1) : rgba(INK, 0.025);
      ctx.beginPath();
      ctx.moveTo(0, top);
      ctx.lineTo(W, top);
      ctx.lineTo(W, fold.y + fold.tilt);
      ctx.lineTo(0, fold.y - fold.tilt);
      ctx.closePath();
      ctx.fill();
      top = fold.y + fold.tilt;
    });

    for (const fold of folds) {
      const y0 = fold.y - fold.tilt;
      const y1 = fold.y + fold.tilt;
      // Shadow band above the ridge.
      for (let d = 12; d > 0; d--) {
        ctx.strokeStyle = rgba(INK, 0.016 * (1 - d / 13));
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(0, y0 - d);
        ctx.lineTo(W, y1 - d);
        ctx.stroke();
      }
      ctx.strokeStyle = rgba(INK, 0.12);
      ctx.lineWidth = 0.9;
      ctx.beginPath();
      ctx.moveTo(0, y0 - 0.8);
      ctx.lineTo(W, y1 - 0.8);
      ctx.stroke();
      // The ridge catches the light.
      ctx.strokeStyle = rgba(LIGHT, 0.85);
      ctx.lineWidth = 1.1;
      ctx.beginPath();
      ctx.moveTo(0, y0 + 0.6);
      ctx.lineTo(W, y1 + 0.6);
      ctx.stroke();
      for (let d = 1; d < 6; d++) {
        ctx.strokeStyle = rgba(LIGHT, 0.08 * (1 - d / 6));
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(0, y0 + 1 + d);
        ctx.lineTo(W, y1 + 1 + d);
        ctx.stroke();
      }
    }

    // One faint lengthwise crease, and a small creased corner.
    const vx = W * 0.63;
    ctx.strokeStyle = rgba(INK, 0.05);
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(vx - 2, 0);
    ctx.lineTo(vx + 3, H);
    ctx.stroke();
    ctx.strokeStyle = rgba(LIGHT, 0.4);
    ctx.lineWidth = 0.8;
    ctx.beginPath();
    ctx.moveTo(vx, 0);
    ctx.lineTo(vx + 5, H);
    ctx.stroke();
    ctx.strokeStyle = rgba(INK, 0.09);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, H * 0.9);
    ctx.quadraticCurveTo(W * 0.12, H * 0.94, W * 0.24, H);
    ctx.stroke();

    // Uneven light: a bright upper left, darker right edge and foot.
    const lamp = ctx.createRadialGradient(W * 0.25, H * 0.1, 0, W * 0.25, H * 0.1, H * 0.75);
    lamp.addColorStop(0, rgba(LIGHT, 0.22));
    lamp.addColorStop(1, rgba(LIGHT, 0));
    ctx.fillStyle = lamp;
    ctx.fillRect(0, 0, W, H);
    const side = ctx.createLinearGradient(0, 0, W, 0);
    side.addColorStop(0, rgba(INK, 0.03));
    side.addColorStop(0.75, rgba(INK, 0));
    side.addColorStop(1, rgba(INK, 0.1));
    ctx.fillStyle = side;
    ctx.fillRect(0, 0, W, H);
    const foot = ctx.createLinearGradient(0, H * 0.6, 0, H);
    foot.addColorStop(0, rgba(INK, 0));
    foot.addColorStop(1, rgba(INK, 0.07));
    ctx.fillStyle = foot;
    ctx.fillRect(0, 0, W, H);
    return el.toDataURL("image/png");
  });
}

/**
 * A mask for thermal ink: mostly opaque, with specks and faint rows where the
 * print head gave less heat. Used as `mask-image` over the printed lines.
 */
export function inkMaskTexture(): string | null {
  return memo("ink-mask", () => {
    const S = 192;
    const made = canvas(S, S);
    if (!made) return null;
    const [el, ctx] = made;
    const img = ctx.createImageData(S, S);
    const rnd = seeded(99);
    const rows = Array.from({ length: S }, () => (rnd() < 0.12 ? 0.72 + rnd() * 0.2 : 1));
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S; x++) {
        const i = (y * S + x) * 4;
        const r = rnd();
        let a = rows[y] * (0.9 + rnd() * 0.1);
        if (r < 0.06) a *= 0.25 + rnd() * 0.4;
        img.data[i] = 0;
        img.data[i + 1] = 0;
        img.data[i + 2] = 0;
        img.data[i + 3] = Math.round(a * 255);
      }
    }
    ctx.putImageData(img, 0, 0);
    return el.toDataURL("image/png");
  });
}
