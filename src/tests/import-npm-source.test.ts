import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { loadImportSources } from "../be/import/config";
import { loadDirPackage } from "../be/import/dir-source";
import { importSource } from "../be/import/index";
import { fetchNpmPackage } from "../be/import/npm-source";
import type { NpmImportSource } from "../be/import/schema";
import { SKILL_MD } from "./fixtures/import-package";

const source: NpmImportSource = {
  id: "team",
  type: "npm",
  package: "@acme/team-skills",
  version: "0.3.0",
  onConflict: "noop",
};

const temps: string[] = [];
const temp = async () => {
  const dir = await mkdtemp(join(tmpdir(), "swarm-npm-"));
  temps.push(dir);
  return dir;
};
afterAll(async () => {
  for (const dir of temps) await rm(dir, { recursive: true, force: true });
});

const tgz = (files: Record<string, string>) => new Bun.Archive(files, { compress: "gzip" }).bytes();
const sri = (bytes: Uint8Array) =>
  `sha512-${new Bun.CryptoHasher("sha512").update(bytes).digest("base64")}`;

/** Fake registry serving one version of `source.package`. */
function registry(tarball: Uint8Array, integrity = sri(tarball)) {
  const hits: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const { pathname } = new URL(req.url);
      hits.push(pathname);
      if (pathname === "/@acme%2fteam-skills/0.3.0") {
        return Response.json({ dist: { tarball: `${server.url}t.tgz`, integrity } });
      }
      if (pathname === "/t.tgz") return new Response(tarball);
      return new Response("not found", { status: 404 });
    },
  });
  return { url: server.url.href, hits, stop: () => server.stop(true) };
}

describe("npm source config", () => {
  test("accepts an exact version and rejects ranges and dist-tags", async () => {
    const env = (version: string) => ({
      SWARM_IMPORT_SOURCES: JSON.stringify([
        { id: "team", type: "npm", package: "@acme/team-skills", version },
      ]),
    });
    expect(await loadImportSources(env("0.3.0-rc.1"))).toEqual([
      { ...source, version: "0.3.0-rc.1" },
    ]);
    for (const version of ["^0.3.0", "~0.3.0", "latest", ">=0.3.0", "v0.3.0", "0.3", "*"]) {
      await expect(loadImportSources(env(version))).rejects.toMatchObject({
        diagnostics: [
          "SWARM_IMPORT_SOURCES.0.version: must be an exact version such as 1.2.3, not a range or dist-tag",
        ],
      });
    }
  });
});

describe("fetchNpmPackage", () => {
  test("verifies, extracts, and reuses the cache without network", async () => {
    const cacheDir = await temp();
    const fake = registry(
      await tgz({
        "package/swarm-import.yaml": "skills:\n  - id: guide\n    dir: skills/guide\n",
        "package/skills/guide/SKILL.md": SKILL_MD("team-guide"),
      }),
    );
    const dir = await fetchNpmPackage(source, { registry: fake.url, cacheDir });
    fake.stop();
    expect(fake.hits).toEqual(["/@acme%2fteam-skills/0.3.0", "/t.tgz"]);
    const pkg = await loadDirPackage({ path: dir });
    expect(pkg.skills.map((skill) => skill.spec.name)).toEqual(["team-guide"]);

    // Registry is down now: the cached version still loads.
    expect(await fetchNpmPackage(source, { registry: fake.url, cacheDir })).toBe(dir);
  });

  test("an integrity mismatch extracts nothing", async () => {
    const cacheDir = await temp();
    const fake = registry(
      await tgz({ "package/skills/guide/SKILL.md": SKILL_MD("team-guide") }),
      sri(new Uint8Array([1, 2, 3])),
    );
    await expect(fetchNpmPackage(source, { registry: fake.url, cacheDir })).rejects.toThrow(
      "@acme/team-skills@0.3.0: tarball does not match dist.integrity",
    );
    fake.stop();
    expect(await readdir(cacheDir)).toEqual([]);
  });

  test("an entry path outside the package rejects the tarball", async () => {
    const cacheDir = await temp();
    const fake = registry(await tgz({ "package/ok.md": "ok", "package/../../escape.md": "x" }));
    await expect(fetchNpmPackage(source, { registry: fake.url, cacheDir })).rejects.toThrow(
      "tarball: an entry path leaves the package",
    );
    fake.stop();
    expect(await readdir(cacheDir)).toEqual([]);
  });

  test("symlinks are never extracted", async () => {
    const work = await temp();
    await Bun.write(join(work, "package/ok.md"), "ok");
    await $`ln -s /etc/passwd ${join(work, "package/link")}`;
    await $`tar -czf ${join(work, "t.tgz")} -C ${work} package`;
    const tarball = await Bun.file(join(work, "t.tgz")).bytes();
    expect((await $`tar -tzf ${join(work, "t.tgz")}`.text()).split("\n")).toContain("package/link");

    const cacheDir = await temp();
    const fake = registry(tarball);
    const dir = await fetchNpmPackage(source, { registry: fake.url, cacheDir });
    fake.stop();
    expect(await readdir(dir)).toEqual(["ok.md"]);
  });
});

describe("importSource with an npm source", () => {
  test("an unreachable registry imports nothing and does not throw", async () => {
    const report = await importSource(source, {
      registry: "http://127.0.0.1:1",
      cacheDir: await temp(),
    });
    expect(report).toMatchObject({
      sourceId: "team",
      failedAt: "fetch",
      error: ["@acme/team-skills@0.3.0: registry unreachable"],
      results: [],
      installed: 0,
    });
  });
});
