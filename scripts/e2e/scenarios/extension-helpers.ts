import { bundleContentHash, canonicalFiles, computeContentHash } from "@desplega/extensions/hashes";
import { ExtensionManifestSchema } from "@desplega/extensions/schemas";
import { type DbFixture, editDbFixture, loadDbFixture } from "../db";
import { type ApiClient, asRecord, asString, expectStatus } from "../http";

/**
 * A new user with the admin role and an MCP token. People cannot be deleted: demote the user
 * when done (the last admin cannot be demoted).
 */
export async function adminToken(api: ApiClient, name: string) {
  const created = await api("POST", "/api/users", { body: { name } });
  expectStatus(created, [200], `create ${name}`);
  const userId = asString(asRecord(asRecord(created.json).user).id, `${name} id`);
  expectStatus(
    await api("PUT", `/api/users/${userId}/roles`, { body: { roles: ["admin"] } }),
    [200],
    `make ${name} an admin`,
  );
  const minted = await api("POST", `/api/users/${userId}/mcp-tokens`, { body: {} });
  expectStatus(minted, [200], `mint a token for ${name}`);
  return { userId, token: asString(asRecord(minted.json).plaintext, `${name} token`) };
}

/**
 * Install an inline bundle with the operator key and return the answer. A config write of
 * EXTENSION_ALLOW_INLINE_INSTALL reloads the API's env on a short debounce: retry until it lands.
 */
export async function installInline(api: ApiClient, body: Record<string, unknown>) {
  const install = () => api("POST", "/api/extensions/install", { body });
  let installed = await install();
  const deadline = Date.now() + 15_000;
  while (
    installed.status === 400 &&
    asRecord(installed.json).error === "inline_install_disabled" &&
    Date.now() < deadline
  ) {
    await Bun.sleep(500);
    installed = await install();
  }
  expectStatus(installed, [200], `install ${String(asRecord(body.manifest).name)}`);
  return asRecord(installed.json);
}

/**
 * Grant `operations` to the active version of an extension, as an admin. A new install runs as
 * the extension itself. Without consent at install (an admin caller, or catalog content of this
 * image) it gets no runtime operation until an admin grants it.
 */
export async function grantActiveVersion(
  api: ApiClient,
  admin: { token: string },
  extensionId: string,
  operations: readonly string[],
): Promise<void> {
  const grants = asRecord((await api("GET", `/api/extensions/${extensionId}/runtime-grants`)).json);
  expectStatus(
    await api("PUT", `/api/extensions/${extensionId}/runtime-grants`, {
      apiKey: admin.token,
      body: {
        version: grants.activeVersion,
        contentHash: grants.activeContentHash,
        operations,
      },
    }),
    [200],
    `grant ${operations.join(", ")} to extension ${extensionId}`,
  );
}

/** One installation as a release from before the extension principal left it. */
export type LegacyExtension = {
  id: string;
  name: string;
  manifest: Record<string, unknown>;
  files: Record<string, string>;
  enabled: boolean;
  /** Older versions, stored before `manifest` and `files` (versions 1, 2, ...). */
  previous?: ReadonlyArray<{ manifest: Record<string, unknown>; files: Record<string, string> }>;
};

/**
 * A copy of the base fixture, migrated, with `extensions` installed as legacy installations:
 * rows written without `identityMode`, so the column default (`legacy`, migration 463) applies,
 * as for every installation that existed before that migration. The newest version holds the
 * given content with its real content hash and is active, so installing the same bundle again
 * adds its assets. `previous` content is stored as the older versions. Every version is written
 * without `identityMode` too: a version stored before migration 463.
 * An enabled one acts through its `ext:<name>` agent, which the API creates when it loads the
 * installation at boot.
 */
export async function legacyExtensionsFixture(
  fixtureName: string,
  extensions: readonly LegacyExtension[],
): Promise<DbFixture> {
  const now = "2026-12-18T00:00:00.000Z";
  return editDbFixture(
    await loadDbFixture("base-db"),
    fixtureName,
    (db) => {
      for (const extension of extensions) {
        // As the install route stores it: the parsed manifest, the files in canonical order.
        const stored = (bundle: {
          manifest: Record<string, unknown>;
          files: Record<string, string>;
        }) => {
          const manifest = ExtensionManifestSchema.parse(bundle.manifest);
          const files = canonicalFiles(bundle.files);
          return {
            manifest,
            files,
            manifestJson: JSON.stringify(manifest),
            contentHash: bundleContentHash(manifest, files),
          };
        };
        const versions = [...(extension.previous ?? []), extension].map(stored);
        const { manifest, files, manifestJson, contentHash } = versions.at(-1)!;
        db.run(
          `INSERT INTO extensions (id, name, description, runtime, manifestJson, contentHash, version, activeVersion, enabled, priority, configJson, status, consecutiveFailures, createdAt, updatedAt)
           VALUES (?, ?, ?, 'api', ?, ?, ?, ?, ?, 100, '{}', ?, 0, ?, ?)`,
          [
            extension.id,
            extension.name,
            manifest.description,
            manifestJson,
            contentHash,
            versions.length,
            versions.length,
            extension.enabled ? 1 : 0,
            extension.enabled ? "enabled" : "disabled",
            now,
            now,
          ],
        );
        versions.forEach((version, index) => {
          db.run(
            `INSERT INTO extension_versions (id, extensionId, version, manifestJson, filesJson, contentHash, changedAt)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [
              `${extension.id}-v${index + 1}`,
              extension.id,
              index + 1,
              version.manifestJson,
              JSON.stringify(version.files),
              version.contentHash,
              now,
            ],
          );
        });
        for (const [path, content] of Object.entries(files)) {
          db.run(
            `INSERT INTO extension_files (id, extensionId, path, content, contentHash)
             VALUES (?, ?, ?, ?, ?)`,
            [`${extension.id}-${path}`, extension.id, path, content, computeContentHash(content)],
          );
        }
      }
    },
    { migrate: true },
  ).fixture;
}
