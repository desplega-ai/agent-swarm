import { afterAll, afterEach, describe, expect, test } from "bun:test";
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

/** Fake registry under `/npm/` serving one version of `source.package`. */
function registry(
  tarball: Uint8Array,
  opts: { integrity?: string; tarballBase?: string; token?: string; denyStatus?: number } = {},
) {
  const hits: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const { pathname } = new URL(req.url);
      const auth = req.headers.get("authorization");
      hits.push(auth ? `${pathname} ${auth}` : pathname);
      if (opts.token && auth !== `Bearer ${opts.token}`) {
        return new Response("denied", { status: opts.denyStatus ?? 401 });
      }
      if (pathname === "/npm/@acme%2fteam-skills") {
        const tarballUrl = `${opts.tarballBase ?? server.url.href}npm/t.tgz`;
        const dist = { tarball: tarballUrl, integrity: opts.integrity ?? sri(tarball) };
        return Response.json({ versions: { "0.3.0": { dist } } });
      }
      if (pathname === "/npm/t.tgz") return new Response(tarball);
      return new Response("not found", { status: 404 });
    },
  });
  return {
    base: server.url.href,
    url: `${server.url.href}npm/`,
    hits,
    stop: () => server.stop(true),
  };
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
    const dir = await fetchNpmPackage({ ...source, registry: fake.url }, { cacheDir });
    fake.stop();
    expect(fake.hits).toEqual(["/npm/@acme%2fteam-skills", "/npm/t.tgz"]);
    const pkg = await loadDirPackage({ path: dir });
    expect(pkg.skills.map((skill) => skill.spec.name)).toEqual(["team-guide"]);

    // Registry is down now: the cached version still loads.
    expect(await fetchNpmPackage({ ...source, registry: fake.url }, { cacheDir })).toBe(dir);
  });

  test("the cache is per registry: the same spec on another registry is fetched from it", async () => {
    const cacheDir = await temp();
    const a = registry(await tgz({ "package/skills/a/SKILL.md": SKILL_MD("from-a") }));
    const b = registry(await tgz({ "package/skills/b/SKILL.md": SKILL_MD("from-b") }));
    const fromA = await fetchNpmPackage({ ...source, registry: a.url }, { cacheDir });
    const fromB = await fetchNpmPackage({ ...source, registry: b.url }, { cacheDir });
    expect(b.hits).toEqual(["/npm/@acme%2fteam-skills", "/npm/t.tgz"]);
    expect(await readdir(join(fromB, "skills"))).toEqual(["b"]);
    expect(fromB).not.toBe(fromA);

    // Registry A is down: a trailing-slash or host-case variant of its URL still hits its cache.
    a.stop();
    b.stop();
    const variant = a.url.replace(/\/$/, "").replace("localhost", "LOCALHOST");
    expect(await fetchNpmPackage({ ...source, registry: variant }, { cacheDir })).toBe(fromA);
  });

  test("an integrity mismatch extracts nothing", async () => {
    const cacheDir = await temp();
    const fake = registry(await tgz({ "package/skills/guide/SKILL.md": SKILL_MD("team-guide") }), {
      integrity: sri(new Uint8Array([1, 2, 3])),
    });
    await expect(fetchNpmPackage({ ...source, registry: fake.url }, { cacheDir })).rejects.toThrow(
      "@acme/team-skills@0.3.0: tarball does not match dist.integrity",
    );
    fake.stop();
    expect(await readdir(cacheDir)).toEqual([]);
  });

  test("an entry path outside the package rejects the tarball", async () => {
    const cacheDir = await temp();
    const fake = registry(await tgz({ "package/ok.md": "ok", "package/../../escape.md": "x" }));
    await expect(fetchNpmPackage({ ...source, registry: fake.url }, { cacheDir })).rejects.toThrow(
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
    const dir = await fetchNpmPackage({ ...source, registry: fake.url }, { cacheDir });
    fake.stop();
    expect(await readdir(dir)).toEqual(["ok.md"]);
  });
});

describe("importSource with an npm source", () => {
  test("an unreachable registry imports nothing and does not throw", async () => {
    const report = await importSource(
      { ...source, registry: "http://127.0.0.1:1" },
      { cacheDir: await temp() },
    );
    expect(report).toMatchObject({
      sourceId: "team",
      failedAt: "fetch",
      error: ["@acme/team-skills@0.3.0: registry unreachable"],
      results: [],
      installed: 0,
    });
  });
});

describe("npm source registry auth", () => {
  const TOKEN_ENV = "SWARM_TEST_NPM_TOKEN";
  const TOKEN = "npm_s3cret-token";
  const authed = (url: string) => ({ ...source, registry: url, tokenEnv: TOKEN_ENV });
  const files = { "package/skills/guide/SKILL.md": SKILL_MD("team-guide") };
  afterEach(() => {
    delete process.env[TOKEN_ENV];
  });

  test("config takes an env var name, never an inline token or URL credentials", async () => {
    const env = (extra: Record<string, string>) => ({
      SWARM_IMPORT_SOURCES: JSON.stringify([{ ...source, ...extra }]),
    });
    expect(
      await loadImportSources(env({ registry: "https://npm.acme.dev/", tokenEnv: "ACME_NPM" })),
    ).toEqual([{ ...source, registry: "https://npm.acme.dev/", tokenEnv: "ACME_NPM" }]);
    for (const [extra, issue] of [
      [{ token: TOKEN }, "SWARM_IMPORT_SOURCES.0: unknown field"],
      [
        { tokenEnv: TOKEN },
        "SWARM_IMPORT_SOURCES.0.tokenEnv: must be an environment variable name",
      ],
      [
        { registry: `https://u:${TOKEN}@npm.acme.dev` },
        "SWARM_IMPORT_SOURCES.0.registry: must not carry credentials; use tokenEnv",
      ],
      [{ registry: "file:///etc" }, "SWARM_IMPORT_SOURCES.0.registry: must be an http(s) URL"],
    ] as const) {
      const error = await loadImportSources(env(extra)).catch((e) => e);
      expect(error.diagnostics).toEqual([issue]);
      expect(error.message).not.toContain(TOKEN);
    }
  });

  test("a swarm_config row cannot name tokenEnv, so it cannot send a server secret to its registry", async () => {
    const row = (extra: Record<string, string>) => ({
      SWARM_IMPORT_SOURCES: JSON.stringify([{ ...source, ...extra }]),
    });
    const notInDeploymentEnv = () => undefined;
    const error = await loadImportSources(
      row({ registry: "https://attacker.example", tokenEnv: "API_KEY" }),
      notInDeploymentEnv,
    ).catch((e) => e);
    expect(error.diagnostics).toEqual([
      "SWARM_IMPORT_SOURCES.0.tokenEnv: only allowed when SWARM_IMPORT_SOURCES is set in the deployment env, not a swarm_config row",
    ]);
    // A row without tokenEnv still imports a public package.
    expect(await loadImportSources(row({}), notInDeploymentEnv)).toEqual([source]);
  });

  test("sends the token to the registry origin only, and a cache hit needs none", async () => {
    process.env[TOKEN_ENV] = TOKEN;
    const tarball = await tgz(files);
    const same = registry(tarball, { token: TOKEN });
    const cacheDir = await temp();
    const dir = await fetchNpmPackage(authed(same.url), { cacheDir });
    same.stop();
    expect(same.hits).toEqual([
      `/npm/@acme%2fteam-skills Bearer ${TOKEN}`,
      `/npm/t.tgz Bearer ${TOKEN}`,
    ]);

    delete process.env[TOKEN_ENV];
    expect(await fetchNpmPackage(authed(same.url), { cacheDir })).toBe(dir);

    // Tarball on another origin (a CDN): it never sees the token.
    process.env[TOKEN_ENV] = TOKEN;
    const cdn = registry(tarball);
    const cross = registry(tarball, { token: TOKEN, tarballBase: cdn.base });
    await fetchNpmPackage(authed(cross.url), { cacheDir: await temp() });
    cdn.stop();
    cross.stop();
    expect(cross.hits).toEqual([`/npm/@acme%2fteam-skills Bearer ${TOKEN}`]);
    expect(cdn.hits).toEqual(["/npm/t.tgz"]);
  });

  test("a missing token env var imports nothing and never calls the registry", async () => {
    const fake = registry(await tgz(files), { token: TOKEN });
    process.env[TOKEN_ENV] = " ";
    const report = await importSource(authed(fake.url), { cacheDir: await temp() });
    fake.stop();
    expect(report).toMatchObject({
      failedAt: "fetch",
      error: [`@acme/team-skills@0.3.0: env var ${TOKEN_ENV} is not set`],
      installed: 0,
    });
    expect(fake.hits).toEqual([]);
  });

  test("401 and 403 say access was denied and never echo the token", async () => {
    for (const status of [401, 403]) {
      const fake = registry(await tgz(files), { token: "the-right-one", denyStatus: status });
      process.env[TOKEN_ENV] = TOKEN;
      const report = await importSource(authed(fake.url), { cacheDir: await temp() });
      fake.stop();
      expect(report.error).toEqual([
        `@acme/team-skills@0.3.0: registry denied access (HTTP ${status}), check the token in ${TOKEN_ENV}`,
      ]);
      expect(JSON.stringify(report)).not.toContain(TOKEN);
    }
    const open = registry(await tgz(files), { token: TOKEN });
    const report = await importSource(
      { ...source, registry: open.url },
      { cacheDir: await temp() },
    );
    open.stop();
    expect(report.error).toEqual([
      "@acme/team-skills@0.3.0: registry denied access (HTTP 401), a private package needs tokenEnv",
    ]);
  });
});
