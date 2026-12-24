/**
 * The `npm` import source (#4101): one exact version of a package on the
 * public registry or a private one (`registry` + `tokenEnv`).
 *
 * Reads the package's registry metadata, downloads the tarball, checks it
 * against `dist.integrity` (sha512), and extracts its regular files into a
 * cache keyed by that integrity. The `dir` pipeline then reads the tree.
 * Nothing from the package runs: no install, no lifecycle scripts. Symlinks,
 * hard links and devices are never extracted, and an entry path that leaves
 * the package rejects the whole tarball.
 *
 * A cached version needs no network and no token. Every failure throws before
 * anything is written to the database. Error text never carries the token.
 */

import { mkdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { isSafeBundlePath } from "@desplega/extensions/bundle-path";
import { swarmDataDir } from "../../utils/data-dir";
import type { NpmImportSource } from "./schema";

export type NpmSourceOptions = { cacheDir?: string };

const DEFAULT_REGISTRY = "https://registry.npmjs.org";
const FETCH_TIMEOUT_MS = 30_000;
/** Caps the unpacked tar, so a gzip bomb fails instead of filling memory. */
const MAX_UNPACKED_BYTES = 200 * 1024 * 1024;

async function get(
  url: string,
  what: string,
  headers: Record<string, string>,
  tokenEnv: string | undefined,
): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch {
    throw new Error(`${what}: registry unreachable`);
  }
  if (response.status === 401 || response.status === 403) {
    const hint = tokenEnv ? `check the token in ${tokenEnv}` : "a private package needs tokenEnv";
    throw new Error(`${what}: registry denied access (HTTP ${response.status}), ${hint}`);
  }
  if (!response.ok) throw new Error(`${what}: registry answered HTTP ${response.status}`);
  return response;
}

const sha512Of = (integrity: unknown) =>
  typeof integrity === "string"
    ? integrity
        .split(/\s+/)
        .find((hash) => hash.startsWith("sha512-"))
        ?.slice("sha512-".length)
    : undefined;

/** Paths below the tarball's top folder (`package/` by npm convention). Throws on any unsafe entry. */
async function readTarball(gzipped: Uint8Array): Promise<Map<string, Blob>> {
  let entries: Map<string, Blob>;
  try {
    const tar = gunzipSync(gzipped, { maxOutputLength: MAX_UNPACKED_BYTES });
    // Bun.Archive returns regular files only: links and devices never reach the disk.
    entries = await new Bun.Archive(tar).files();
  } catch {
    throw new Error(
      `tarball: not a gzipped tar, or larger than ${MAX_UNPACKED_BYTES / 1024 / 1024} MiB unpacked`,
    );
  }
  const files = new Map<string, Blob>();
  for (const [entry, blob] of entries) {
    const path = entry.split("/").slice(1).join("/");
    if (!isSafeBundlePath(path)) throw new Error("tarball: an entry path leaves the package");
    files.set(path, blob);
  }
  return files;
}

/** Fetch (or reuse) the version and return the directory holding its files. */
export async function fetchNpmPackage(
  source: NpmImportSource,
  options: NpmSourceOptions = {},
): Promise<string> {
  // URL normalizes host case and default port; the trailing slash is stripped so variants share one key.
  const registry = new URL(source.registry ?? DEFAULT_REGISTRY).href.replace(/\/+$/, "");
  const cacheDir = options.cacheDir ?? join(swarmDataDir(), "import-cache", "npm");
  const spec = `${source.package}@${source.version}`;
  // Keyed by registry too: another registry serving the same spec must be fetched, never served this one's tarball.
  const pointer = join(
    cacheDir,
    new Bun.CryptoHasher("sha256").update(`${registry}\n${spec}`).digest("hex"),
  );
  const dirOf = (sha512: string) => join(cacheDir, Buffer.from(sha512, "base64").toString("hex"));

  // A published version never changes, so a cached one is reused without asking the registry.
  const cached = await Bun.file(pointer)
    .text()
    .catch(() => null);
  if (cached !== null) {
    const dir = dirOf(cached.trim());
    if ((await stat(dir).catch(() => null))?.isDirectory()) return dir;
  }

  const token = source.tokenEnv ? process.env[source.tokenEnv]?.trim() : undefined;
  if (source.tokenEnv && !token) throw new Error(`${spec}: env var ${source.tokenEnv} is not set`);
  const auth: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};

  // The whole packument (abbreviated form where supported): every registry serves it,
  // unlike the `<name>/<version>` route.
  const packument = (await (
    await get(
      `${registry}/${source.package.replace("/", "%2f")}`,
      spec,
      { ...auth, Accept: "application/vnd.npm.install-v1+json, application/json" },
      source.tokenEnv,
    )
  )
    .json()
    .catch(() => null)) as {
    versions?: Record<string, { dist?: { tarball?: unknown; integrity?: unknown } }>;
  } | null;
  const dist = packument?.versions?.[source.version]?.dist;
  const expected = sha512Of(dist?.integrity);
  const tarballUrl = dist?.tarball;
  if (!expected || typeof tarballUrl !== "string") {
    throw new Error(
      `${spec}: version missing from registry metadata, or it has no tarball or sha512 integrity`,
    );
  }

  // The token goes only to the registry's own origin. fetch drops it on a cross-origin redirect.
  const sameOrigin = URL.parse(tarballUrl)?.origin === new URL(registry).origin;
  const gzipped = new Uint8Array(
    await (
      await get(tarballUrl, `${spec} tarball`, sameOrigin ? auth : {}, source.tokenEnv)
    ).arrayBuffer(),
  );
  const actual = new Bun.CryptoHasher("sha512").update(gzipped).digest("base64");
  if (actual !== expected) throw new Error(`${spec}: tarball does not match dist.integrity`);

  const files = await readTarball(gzipped);
  const dir = dirOf(expected);
  if (!(await stat(dir).catch(() => null))?.isDirectory()) {
    const staging = `${dir}.tmp-${crypto.randomUUID()}`;
    try {
      for (const [path, blob] of files) await Bun.write(join(staging, path), blob);
      await mkdir(staging, { recursive: true });
      await rename(staging, dir);
    } catch (error) {
      await rm(staging, { recursive: true, force: true });
      // Another process may have extracted the same tarball first.
      if (!(await stat(dir).catch(() => null))?.isDirectory()) throw error;
    }
  }
  await Bun.write(pointer, expected);
  return dir;
}
