/**
 * PNG export of the receipt share card and of one story slide, with
 * `modern-screenshot` like the page screenshot of the session panel.
 */
import { domToBlob } from "modern-screenshot";
import { withFontImports } from "@/components/session-panel/page-screenshot";

/** The share card size: 4:5, the size social feeds show in full. */
export const RECEIPT_W = 1080;
export const RECEIPT_H = 1350;

/**
 * The receipt node as a 1080 x 1350 PNG. The node may sit in a scaled
 * preview, so the size is explicit (the bounding box is the scaled one).
 * Fonts come from the Google Fonts CDN: wait for them, then inline them
 * through `withFontImports`, or the image falls back to system fonts.
 */
export async function receiptPng(node: HTMLElement): Promise<Blob> {
  await document.fonts.ready;
  return withFontImports(() =>
    domToBlob(node, { width: RECEIPT_W, height: RECEIPT_H, scale: 1, type: "image/png" }),
  );
}

/** The profile card is a square: drawn at this size, exported at `PROFILE_PNG`. */
export const PROFILE_SIZE = 420;
export const PROFILE_PNG = 1080;

/** The profile card node as a 1080 x 1080 PNG, like the receipt. */
export async function profilePng(node: HTMLElement): Promise<Blob> {
  await document.fonts.ready;
  return withFontImports(() =>
    domToBlob(node, {
      width: PROFILE_SIZE,
      height: PROFILE_SIZE,
      scale: PROFILE_PNG / PROFILE_SIZE,
      type: "image/png",
    }),
  );
}

/** A story slide exports at the Stories size: 1080 px wide, 9:16. */
export const SLIDE_PNG_W = 1080;
/** The viewer's controls carry this attribute: they stay out of the image. */
export const EXPORT_HIDE_ATTR = "data-export-hide";
/** Text that only the image shows (the year, the site) carries this one. */
export const EXPORT_ONLY_ATTR = "data-export-only";

/**
 * The story stage as a PNG, 1080 px wide. The stage sits scaled and rounded
 * in the page: the copy is drawn at its design size with square corners, so
 * the image fills its frame. Controls are left out and the export-only text
 * turns visible.
 */
export async function slidePng(stage: HTMLElement, width: number, height: number): Promise<Blob> {
  await document.fonts.ready;
  return withFontImports(() =>
    domToBlob(stage, {
      width,
      height,
      scale: SLIDE_PNG_W / width,
      type: "image/png",
      style: { transform: "none", borderRadius: "0", borderColor: "transparent" },
      filter: (node) => !(node instanceof Element && node.hasAttribute(EXPORT_HIDE_ATTR)),
      onCloneEachNode: (cloned) => {
        if (cloned instanceof HTMLElement && cloned.hasAttribute(EXPORT_ONLY_ATTR)) {
          cloned.style.opacity = "1";
        }
      },
    }),
  );
}

export function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.click();
  // Some browsers cancel the download when the URL goes at once.
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Copying an image needs the async clipboard and `ClipboardItem` (not in every browser). */
export function canCopyImage(): boolean {
  return typeof ClipboardItem !== "undefined" && typeof navigator.clipboard?.write === "function";
}

/**
 * Copies the PNG. The item takes the promise, not the blob: Safari allows the
 * write only inside the click, before the render finishes.
 */
export function copyPng(png: Promise<Blob>): Promise<void> {
  return navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
}
