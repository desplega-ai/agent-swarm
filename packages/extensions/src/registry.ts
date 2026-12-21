import {
  ExtensionHttpUrlSchema,
  LISTING_MEDIA_PATH_PATTERN,
  REGISTRY_BUNDLE_PATH_PATTERN,
  REGISTRY_HTTP_URL_PATTERN,
  RegistryContentHashSchema,
  ResolvedExtensionListingMediaSchema,
  ResolvedExtensionListingNeedSchema,
  ResolvedExtensionListingPricingSchema,
  ResolvedExtensionListingSchema,
} from "./listing";
import { ExtensionBundlePathSchema, ExtensionManifestSchema, SemverSchema } from "./schemas";
import { z } from "./zod-openapi";

export {
  ExtensionHttpUrlSchema,
  LISTING_MEDIA_PATH_PATTERN,
  REGISTRY_BUNDLE_PATH_PATTERN,
  REGISTRY_HTTP_URL_PATTERN,
  RegistryContentHashSchema,
};

/** Contract version of the remote extension registry API (`/v1`), independent of CLI releases. */
export const REGISTRY_API_VERSION = "1.0.0";
/** Default production origin for the remote extension package registry. */
export const REGISTRY_DEFAULT_URL = "https://registry.agent-swarm.dev";

const RegistryTimestampSchema = z.iso.datetime({ offset: true });

export const RegistryPackagePricingSchema = ResolvedExtensionListingPricingSchema;
export type RegistryPackagePricing = z.infer<typeof RegistryPackagePricingSchema>;

export const RegistryPackageNeedSchema = ResolvedExtensionListingNeedSchema;
export type RegistryPackageNeed = z.infer<typeof RegistryPackageNeedSchema>;

export const RegistryPackageMediaSchema = ResolvedExtensionListingMediaSchema;
export type RegistryPackageMedia = z.infer<typeof RegistryPackageMediaSchema>;

/** Query parameters for `GET /v1/packages`. */
export const RegistryListPackagesQuerySchema = z.object({
  q: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe(
      "Fuzzy search query matched against the registry's build-time Orama index (name, title, description, category, tags, highlights, and asset names, typo-tolerant). When set, each returned item includes `score`. When omitted, returns the full list without `score`.",
    ),
  category: z.string().trim().min(1).max(60).optional().describe("Optional category filter."),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe("Optional maximum number of packages to return (1 to 100)."),
});
export type RegistryListPackagesQuery = z.infer<typeof RegistryListPackagesQuerySchema>;

/**
 * List item returned by `GET /v1/packages`: carries the resolved listing fields
 * plus `updatedAt`. No `visibility` field in v1 (every package is visible to
 * every swarm). Forward-compatible: response objects are non-strict and
 * `events`, `operations`, `assets[].kind`, and `needs[].kind` are open strings.
 */
export const RegistryPackageSummarySchema = ResolvedExtensionListingSchema.extend({
  updatedAt: RegistryTimestampSchema.describe("ISO-8601 timestamp of the latest update."),
}).openapi("RegistryPackageSummary");
export type RegistryPackageSummary = z.infer<typeof RegistryPackageSummarySchema>;

export const RegistryPackageListResponseSchema = z
  .object({
    packages: z
      .array(RegistryPackageSummarySchema)
      .describe(
        "Matching packages (ranked with `score` when `q` is supplied, or the full list without `score` when `q` is omitted).",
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

export const RegistryPackageDetailSchema = RegistryPackageSummarySchema.extend({
  manifest: ExtensionManifestSchema,
  readme: z.string().nullable().describe("Markdown README content, or null when absent."),
  versions: z.array(RegistryPackageVersionSchema).describe("Published versions of this package."),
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
