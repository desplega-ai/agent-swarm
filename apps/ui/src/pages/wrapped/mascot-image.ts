import type { MascotArt } from "./slides/mascots";

/** A square tile fits the mascot in this share of its side: the avatar is cut round. */
const TILE_FIT = 0.82;

/** The dark card color as the browser resolved it (the token is a CSS variable). */
function cardColor(): string {
  const probe = document.createElement("span");
  probe.style.backgroundColor = "var(--color-card)";
  document.body.append(probe);
  const color = getComputedStyle(probe).backgroundColor;
  probe.remove();
  return color;
}

function toBlob(canvas: HTMLCanvasElement, type: string): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("no image"))), type, 0.92);
  });
}

async function load(art: MascotArt): Promise<HTMLImageElement> {
  const img = new Image();
  img.src = art.src;
  await img.decode();
  return img;
}

/** The mascot alone: a transparent PNG at the size of the render. */
export async function mascotPng(art: MascotArt): Promise<Blob> {
  const img = await load(art);
  const canvas = document.createElement("canvas");
  canvas.width = art.w;
  canvas.height = art.h;
  canvas.getContext("2d")?.drawImage(img, 0, 0, art.w, art.h);
  return toBlob(canvas, "image/png");
}

/**
 * The mascot on a dark square tile, as a profile image. WebP keeps it far
 * under the 1 MB icon limit. A browser that cannot write WebP gives a PNG.
 */
export async function mascotAvatar(art: MascotArt, size = 512): Promise<Blob> {
  const img = await load(art);
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("no canvas");
  ctx.fillStyle = cardColor();
  ctx.fillRect(0, 0, size, size);
  const scale = (size * TILE_FIT) / Math.max(art.w, art.h);
  const w = art.w * scale;
  const h = art.h * scale;
  ctx.drawImage(img, (size - w) / 2, (size - h) / 2, w, h);
  return toBlob(canvas, "image/webp");
}
