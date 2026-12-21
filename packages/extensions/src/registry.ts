import {
  ExtensionBundlePathSchema,
  ExtensionManifestSchema,
  ExtensionNameSchema,
  SemverSchema,
} from "./schemas";
import { z } from "./zod-openapi";

/** Contract version of the remote extension registry API (`/v1`), independent of CLI releases. */
export const REGISTRY_API_VERSION = "1.0.0";
/** Default production origin for the remote extension package registry. */
export const REGISTRY_DEFAULT_URL = "https://registry.agent-swarm.dev";
/** Conventional v1 `needs[].kind` values. The schema keeps `kind` an open string for forward compatibility. */
export const REGISTRY_NEED_KINDS = ["integration", "param", "config"] as const;

/** Lowercase 64-character hex SHA-256 digest computed with `bundleContentHash`. */
export const RegistryContentHashSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, "must be a 64-character lowercase hex SHA-256 digest")
  .describe(
    "Lowercase 64-character hex SHA-256 digest from bundleContentHash(manifest, files) after ExtensionManifestSchema parsing and path sorting.",
  );

/**
 * JSON Schema approximation of `isSafeBundlePath` (relative POSIX path, no
 * leading slash, no empty/dot/parent segments, no backslash or NUL. Max length
 * 256 is emitted alongside this pattern). Zod (`ExtensionBundlePathSchema` /
 * `isSafeBundlePath`) is the validation authority.
 */
export const REGISTRY_BUNDLE_PATH_PATTERN =
  "^(?:(?:[^./\\\\\\u0000]|\\.[^./\\\\\\u0000]|\\.\\.[^/\\\\\\u0000])[^/\\\\\\u0000]*)(?:/(?:[^./\\\\\\u0000]|\\.[^./\\\\\\u0000]|\\.\\.[^/\\\\\\u0000])[^/\\\\\\u0000]*)*$";

/**
 * JSON Schema HTTP(S) URL pattern emitted on media URLs. Zod (`z.url` with the
 * `http`/`https` protocol check) is the validation authority.
 */
export const REGISTRY_HTTP_URL_PATTERN = "^[Hh][Tt][Tt][Pp][Ss]?://[^/\\s][^\\s]*$";

const RegistryTimestampSchema = z.iso.datetime({ offset: true });
const RegistryHttpUrlSchema = z
  .url({ protocol: /^https?$/ })
  .openapi({ format: "uri", pattern: REGISTRY_HTTP_URL_PATTERN });

export const RegistryPackagePricingSchema = z
  .enum(["free", "paid"])
  .openapi("RegistryPackagePricing");
export type RegistryPackagePricing = z.infer<typeof RegistryPackagePricingSchema>;

export const RegistryPackageVisibilitySchema = z
  .enum(["public", "private"])
  .openapi("RegistryPackageVisibility");
export type RegistryPackageVisibility = z.infer<typeof RegistryPackageVisibilitySchema>;

export const RegistryAssetCountsSchema = z
  .record(z.string().min(1), z.number().int().nonnegative())
  .describe(
    "Count of bundled assets per kind (hooks, scripts, schedules, workflows, skills, agentProfiles, apps). Open map for forward compatibility.",
  );
export type RegistryAssetCounts = z.infer<typeof RegistryAssetCountsSchema>;

/**
 * One package requirement surfaced before install. Manifests have no package-level
 * `needs` field today (`requires` and `placeholders` live on schedules/workflows and
 * `config` on hooks), so v1 uses a non-strict `{ kind, name, description? }` list.
 */
export const RegistryPackageNeedSchema = z
  .object({
    kind: z
      .string()
      .min(1)
      .describe(
        "Requirement category (conventional v1 values: integration, param, config). Open string for forward compatibility.",
      ),
    name: z
      .string()
      .min(1)
      .describe("Requirement name, such as github, REPO_URL, or a config key."),
    description: z.string().min(1).optional().describe("Optional setup explanation."),
  })
  .openapi("RegistryPackageNeed");
export type RegistryPackageNeed = z.infer<typeof RegistryPackageNeedSchema>;

/**
 * List item returned by `GET /v1/packages`.
 * Forward compatibility: response objects are intentionally non-strict (not `.strict()`)
 * so an older swarm accepts unknown extra fields from a newer registry. `operations` is
 * typed as plain strings, not an enum of `EXTENSION_RUNTIME_OPERATIONS`, so older swarms
 * accept future operation names and exact `kv-namespace:ext:<namespace>` grants.
 */
export const RegistryPackageSummarySchema = z
  .object({
    name: ExtensionNameSchema.describe("Package slug matching manifest.name."),
    description: z.string().describe("Short description of the package."),
    version: SemverSchema.describe("Latest published semantic version."),
    publisher: z.string().min(1).describe("Publisher display name (for example Desplega)."),
    pricing: RegistryPackagePricingSchema,
    visibility: RegistryPackageVisibilitySchema,
    assets: RegistryAssetCountsSchema,
    operations: z
      .array(z.string().min(1))
      .describe(
        "Runtime operations the package code uses (including kv-namespace:ext:<namespace> grants). Open strings, not a fixed enum, for forward compatibility.",
      ),
    needs: z
      .array(RegistryPackageNeedSchema)
      .describe("Integrations, parameters, and configuration required before the package runs."),
    contentHash: RegistryContentHashSchema,
    updatedAt: RegistryTimestampSchema.describe("ISO-8601 timestamp of the latest update."),
  })
  .openapi("RegistryPackageSummary");
export type RegistryPackageSummary = z.infer<typeof RegistryPackageSummarySchema>;

export const RegistryPackageListResponseSchema = z
  .object({
    packages: z
      .array(RegistryPackageSummarySchema)
      .describe(
        "Public packages for every caller, plus private packages authorized for the caller's bearer token.",
      ),
  })
  .openapi("RegistryPackageListResponse");
export type RegistryPackageListResponse = z.infer<typeof RegistryPackageListResponseSchema>;

export const RegistryPackageVersionSchema = z
  .object({
    version: SemverSchema.describe("Published semantic version."),
    contentHash: RegistryContentHashSchema,
    publishedAt: RegistryTimestampSchema.describe("ISO-8601 publish timestamp."),
  })
  .openapi("RegistryPackageVersion");
export type RegistryPackageVersion = z.infer<typeof RegistryPackageVersionSchema>;

export const RegistryPackageMediaSchema = z
  .object({
    icon: RegistryHttpUrlSchema.optional().describe("Optional HTTP(S) URL of a package icon."),
    screenshots: z
      .array(RegistryHttpUrlSchema)
      .optional()
      .describe("Optional HTTP(S) URLs of package screenshots."),
    video: RegistryHttpUrlSchema.optional().describe("Optional HTTP(S) URL of a demo video."),
  })
  .openapi("RegistryPackageMedia");
export type RegistryPackageMedia = z.infer<typeof RegistryPackageMediaSchema>;

export const RegistryPackageDetailSchema = RegistryPackageSummarySchema.extend({
  manifest: ExtensionManifestSchema,
  readme: z.string().nullable().describe("Markdown README content, or null when absent."),
  versions: z.array(RegistryPackageVersionSchema).describe("Published versions of this package."),
  media: RegistryPackageMediaSchema,
}).openapi("RegistryPackageDetail");
export type RegistryPackageDetail = z.infer<typeof RegistryPackageDetailSchema>;

export const RegistryBundleFilesSchema = z
  .record(ExtensionBundlePathSchema, z.string())
  .describe(
    "Map of safe relative POSIX bundle paths (no leading slash, backslashes, null bytes, or empty, dot, or parent segments, at most 256 characters) to UTF-8 file text.",
  );
export type RegistryBundleFiles = z.infer<typeof RegistryBundleFilesSchema>;

export const RegistryBundleResponseSchema = z
  .object({
    manifest: ExtensionManifestSchema,
    files: RegistryBundleFilesSchema,
    contentHash: RegistryContentHashSchema,
  })
  .openapi("RegistryBundleResponse");
export type RegistryBundleResponse = z.infer<typeof RegistryBundleResponseSchema>;

export const RegistryErrorResponseSchema = z
  .object({
    error: z.string().min(1).describe("Human-readable error message."),
  })
  .openapi("RegistryErrorResponse");
export type RegistryErrorResponse = z.infer<typeof RegistryErrorResponseSchema>;
