import { describe, expect, test } from "bun:test";
import { AgentFsError } from "../agent-fs/client";
import type { SignedUrlResult } from "../agent-fs/types";
import {
  blobUrlPlan,
  freshPresignedUrl,
  MEDIA_URL_EXPIRY_MARGIN_MS,
  type MediaSource,
  mediaSourceFrom,
} from "./media";

const MINTED_AT = 1_000_000;

function signed(kind: SignedUrlResult["kind"], expiresIn = 3600): SignedUrlResult {
  return {
    url: `https://storage.example/pic.png?kind=${kind}`,
    path: "/pic.png",
    expiresIn,
    expiresAt: "",
    kind,
  };
}

describe("mediaSourceFrom", () => {
  test("a presigned result is used, with its expiry counted from the mint time", () => {
    expect(mediaSourceFrom({ result: signed("presigned") }, MINTED_AT)).toEqual({
      kind: "presigned",
      url: "https://storage.example/pic.png?kind=presigned",
      expiresAt: MINTED_AT + 3600 * 1000,
    });
  });

  test("a 422 (no presigned URLs on this backend) falls back to blob mode", () => {
    const error = new AgentFsError(422, "UnsupportedOperation", "Not supported");
    expect(mediaSourceFrom({ error }, MINTED_AT)).toEqual({ kind: "blob" });
  });
});

describe("freshPresignedUrl", () => {
  const source: MediaSource = { kind: "presigned", url: "u", expiresAt: 10 * 60_000 };

  test("a URL within 5 minutes of its expiry counts as missing", () => {
    expect(freshPresignedUrl(source, source.expiresAt - MEDIA_URL_EXPIRY_MARGIN_MS)).toBeNull();
    expect(freshPresignedUrl(source, source.expiresAt + 1)).toBeNull();
  });
});

describe("blobUrlPlan", () => {
  const octet = { as: "object-url", type: "application/octet-stream" };

  test("raster images and video never keep their stored type", () => {
    expect(blobUrlPlan("image", "/a/pic.png", "image/png")).toEqual(octet);
    expect(blobUrlPlan("image", "/a/x.png", "text/html")).toEqual(octet);
    expect(blobUrlPlan("image", "/a/photo.JPG")).toEqual(octet);
    expect(blobUrlPlan("video", "/a/clip.mp4", "video/mp4")).toEqual(octet);
    expect(blobUrlPlan("video", "/a/clip.svg", "image/svg+xml")).toEqual(octet);
  });

  test("a PDF is always application/pdf", () => {
    expect(blobUrlPlan("pdf", "/a/doc.pdf", "text/html")).toEqual({
      as: "object-url",
      type: "application/pdf",
    });
  });

  test("audio gets the type of its extension, never its stored type", () => {
    expect(blobUrlPlan("audio", "/m/chime.mp3", "application/octet-stream")).toEqual({
      as: "object-url",
      type: "audio/mpeg",
    });
    expect(blobUrlPlan("audio", "/m/tone.WAV", "text/html")).toEqual({
      as: "object-url",
      type: "audio/wav",
    });
    // An extensionless voice note (opened as audio by its stored type).
    expect(blobUrlPlan("audio", "/m/voice-note", "text/html")).toEqual(octet);
  });

  test("SVG by extension or by stored type becomes a data URL", () => {
    const svg = { as: "data-url", type: "image/svg+xml" };
    expect(blobUrlPlan("image", "/a/logo.svg", "text/html")).toEqual(svg);
    expect(blobUrlPlan("image", "/a/LOGO.SVG")).toEqual(svg);
    expect(blobUrlPlan("image", "/a/logo", "image/svg+xml; charset=utf-8")).toEqual(svg);
  });
});
