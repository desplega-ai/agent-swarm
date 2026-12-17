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

/**
 * A newer deploy is live. `version` is null when its manifest does not say.
 * `chunkFailed`: a chunk of this build failed to load, which proves its files
 * are gone whatever the manifest says next.
 */
export interface PendingAppUpdate {
  version: string | null;
  chunkFailed: boolean;
}

/**
 * The pending update after a `/version.json` read. A different build marks it
 * pending. The running build again (a rollback, a reverted deploy) clears an
 * update that only the manifest reported; one a chunk failure proved stays,
 * without naming the rolled-back version.
 */
export function pendingAfterManifest(
  current: PendingAppUpdate | null,
  manifest: { buildId: string; version: string | null } | null,
  running: string,
): PendingAppUpdate | null {
  if (!manifest) return current;
  const chunkFailed = current?.chunkFailed ?? false;
  if (manifest.buildId !== running) return { version: manifest.version, chunkFailed };
  return chunkFailed ? { version: null, chunkFailed } : null;
}

/**
 * Orders `/version.json` reads that overlap (a slow answer, then a focus 30 s
 * later). Each read takes a ticket when it starts; its answer applies only
 * when no read started after it has applied. A late answer about the deploy a
 * newer read replaced, or about a rolled-back one, is obsolete and dropped. A
 * read that gave no manifest applies nothing, so it never blocks an older one.
 */
export function manifestReadOrder() {
  let started = 0;
  let applied = 0;
  return {
    start(): number {
      started += 1;
      return started;
    },
    /** True when the read with `ticket` may apply its answer; it then counts as applied. */
    apply(ticket: number): boolean {
      if (ticket < applied) return false;
      applied = ticket;
      return true;
    },
  };
}

/** The pending update after a chunk of this build failed to load. */
export function pendingAfterChunkError(current: PendingAppUpdate | null): PendingAppUpdate {
  return { version: current?.version ?? null, chunkFailed: true };
}

/**
 * Whether a route change should full-load the new build. Only with an update
 * pending, only for a new pathname (filters and tabs rewrite the search params
 * in place, and a reload there drops what the user typed), and never while a
 * send is in flight: a reload aborts its uploads and requests, so the page
 * stays client-side until the next page change after the send settles.
 */
export function shouldLoadUpdateOnNavigation(args: {
  pending: PendingAppUpdate | null;
  fromPathname: string;
  toPathname: string;
  sending: boolean;
}): boolean {
  if (!args.pending || args.sending) return false;
  return args.fromPathname !== args.toPathname;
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
