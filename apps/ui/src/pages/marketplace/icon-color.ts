import { useEffect, useState } from "react";
import { PACKAGE_LISTINGS } from "./package-listings";

/** The icon image of an extension, when it has one. */
export function packageIconSrc(name: string): string | undefined {
  return Object.hasOwn(PACKAGE_LISTINGS, name) ? `/marketplace/icons/${name}.webp` : undefined;
}

/** The cover image (16:9) of an extension, when it has one. */
export function packageCoverSrc(name: string): string | undefined {
  return Object.hasOwn(PACKAGE_LISTINGS, name) ? `/marketplace/covers/${name}.webp` : undefined;
}

/** The two colors of an icon: its background (the edge) and its object (the center). */
export interface IconAccent {
  edge: string;
  center: string;
}

const STORE_PREFIX = "marketplace-icon-colors:";
const SIZE = 16;
const pending = new Map<string, Promise<IconAccent | null>>();

/** The mean color of an area by alpha, or `null` when the area is fully transparent. */
function mean(data: Uint8ClampedArray, inArea: (x: number, y: number) => boolean): string | null {
  const sum = [0, 0, 0];
  let weight = 0;
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      if (!inArea(x, y)) continue;
      const at = (y * SIZE + x) * 4;
      const alpha = data[at + 3] ?? 0;
      for (let channel = 0; channel < 3; channel++) {
        sum[channel] += (data[at + channel] ?? 0) * alpha;
      }
      weight += alpha;
    }
  }
  return weight ? `rgb(${sum.map((value) => Math.round(value / weight)).join(" ")})` : null;
}

/**
 * The colors of an icon. `edge` is the mean of its outer pixels: the background. `center` is
 * the mean of its middle half: the object. The mean of the full image is not used, because an
 * amber object on a blue background gives a gray.
 */
function sample(src: string): Promise<IconAccent | null> {
  const running = pending.get(src);
  if (running) return running;
  const next = new Promise<IconAccent | null>((resolve) => {
    const image = new Image();
    // A registry icon is on another host: without CORS the canvas refuses to give its pixels.
    image.crossOrigin = "anonymous";
    image.referrerPolicy = "no-referrer";
    image.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = SIZE;
      canvas.height = SIZE;
      const context = canvas.getContext("2d");
      if (!context) return resolve(null);
      context.drawImage(image, 0, 0, SIZE, SIZE);
      const { data } = context.getImageData(0, 0, SIZE, SIZE);
      const last = SIZE - 1;
      const from = SIZE / 4;
      const to = SIZE - from;
      const edge = mean(data, (x, y) => x === 0 || x === last || y === 0 || y === last);
      const center = mean(data, (x, y) => x >= from && x < to && y >= from && y < to);
      resolve(edge && center ? { edge, center } : null);
    };
    image.onerror = () => resolve(null);
    image.src = src;
  });
  pending.set(src, next);
  return next;
}

/** True when a color of an `IconAccent` is light, so that text on it must be dark. */
export function isLightColor(color: string): boolean {
  const [red = 0, green = 0, blue = 0] = (color.match(/\d+/g) ?? []).map(Number);
  const linear = (value: number) => {
    const unit = value / 255;
    return unit <= 0.04045 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue) > 0.35;
}

function stored(src: string): IconAccent | null {
  const [edge, center] = (localStorage.getItem(STORE_PREFIX + src) ?? "").split("|");
  return edge && center ? { edge, center } : null;
}

/**
 * The colors of an icon, or `null` while they are unknown or when the icon has no file. The
 * last result for a file is kept in the browser, so a banner has its colors at first paint.
 */
export function useIconAccent(src: string | undefined): IconAccent | null {
  const [accent, setAccent] = useState<{ src: string; colors: IconAccent | null } | null>(null);
  useEffect(() => {
    if (!src) return;
    let live = true;
    void sample(src).then((colors) => {
      if (!live) return;
      if (colors) localStorage.setItem(STORE_PREFIX + src, `${colors.edge}|${colors.center}`);
      else localStorage.removeItem(STORE_PREFIX + src);
      setAccent({ src, colors });
    });
    return () => {
      live = false;
    };
  }, [src]);
  if (!src) return null;
  if (accent?.src === src) return accent.colors;
  return stored(src);
}
