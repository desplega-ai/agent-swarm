/**
 * New-deploy detection for the dashboard.
 *
 * A production build stamps a content-derived build id into `index.html`
 * (`<meta name="app-build-id">`) and writes the same id to `/version.json`
 * (see `buildVersionManifest` in vite.config.ts). The running tab compares its
 * own id with the deployed one and, when they differ, marks an update pending:
 * the header health dot offers a reload and the next route change loads the
 * new build, instead of a lazy route requesting a chunk the new deploy no
 * longer has.
 */

export const BUILD_ID_META_NAME = "app-build-id";
export const VERSION_FILE_PATH = "/version.json";

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/**
 * Reads a parsed `/version.json` body. Null without a `buildId`; `version` is
 * null for manifests written before it was added.
 */
export function parseVersionManifest(
  body: unknown,
): { buildId: string; version: string | null } | null {
  if (typeof body !== "object" || body === null) return null;
  const { buildId, version } = body as { buildId?: unknown; version?: unknown };
  const id = nonEmptyString(buildId);
  return id ? { buildId: id, version: nonEmptyString(version) } : null;
}

/**
 * The pending-update line. Names the version jump when the deployed version is
 * known, so a reload reads as a real upgrade.
 */
export function appUpdateText(running: string, deployed: string | null): string {
  if (!deployed) return "Dashboard update available";
  if (deployed !== running) return `Dashboard update: v${running} → v${deployed}`;
  return `Dashboard update: new build of v${deployed}`;
}

const CHUNK_ERROR_PATTERNS = [
  // Chromium
  "Failed to fetch dynamically imported module",
  // Firefox
  "error loading dynamically imported module",
  // Safari / WebKit
  "Importing a module script failed",
  // A missing chunk served as the SPA's index.html instead of a 404.
  "is not a valid JavaScript MIME type",
  "Failed to load module script",
  // Vite's preload helper (`vite:preloadError`) for a route's CSS.
  "Unable to preload CSS",
];

/** True when an error means a lazily loaded chunk of an older build is gone. */
export function isChunkLoadError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "ChunkLoadError") return true;
  const msg = error.message;
  if (CHUNK_ERROR_PATTERNS.some((pattern) => msg.includes(pattern))) return true;
  return /Loading (CSS )?chunk .* failed/i.test(msg);
}
