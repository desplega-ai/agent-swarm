/**
 * PNG export of the receipt share card, with `modern-screenshot` like the
 * page screenshot of the session panel.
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
