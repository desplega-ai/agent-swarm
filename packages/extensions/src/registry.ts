import {
  ExtensionHttpUrlSchema,
  LISTING_MEDIA_PATH_PATTERN,
  REGISTRY_FILE_PATH_PATTERN,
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
  REGISTRY_FILE_PATH_PATTERN,
  REGISTRY_HTTP_URL_PATTERN,
  RegistryContentHashSchema,
};

/** Contract version of the remote extension registry API (`/v1`), independent of CLI releases. */
export const REGISTRY_API_VERSION = "1.0.0";
/** Default production origin for the remote extension registry. */
export const REGISTRY_DEFAULT_URL = "https://registry.agent-swarm.dev";

const RegistryTimestampSchema = z.iso.datetime({ offset: true });

export const RegistryExtensionPricingSchema = ResolvedExtensionListingPricingSchema;
export type RegistryExtensionPricing = z.infer<typeof RegistryExtensionPricingSchema>;

export const RegistryExtensionNeedSchema = ResolvedExtensionListingNeedSchema;
export type RegistryExtensionNeed = z.infer<typeof RegistryExtensionNeedSchema>;

export const RegistryExtensionMediaSchema = ResolvedExtensionListingMediaSchema;
export type RegistryExtensionMedia = z.infer<typeof RegistryExtensionMediaSchema>;

/** Query parameters for `GET /v1/extensions`. */
export const RegistryListExtensionsQuerySchema = z.object({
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
    .describe("Optional maximum number of extensions to return (1 to 100)."),
});
export type RegistryListExtensionsQuery = z.infer<typeof RegistryListExtensionsQuerySchema>;

/**
 * List item returned by `GET /v1/extensions`: carries the resolved listing fields
 * plus `updatedAt`. No `visibility` field in v1 (every extension is visible to
 * every swarm). Forward-compatible: response objects are non-strict and
 * `events`, `operations`, `assets[].kind`, and `needs[].kind` are open strings.
 */
export const RegistryExtensionSummarySchema = ResolvedExtensionListingSchema.extend({
  updatedAt: RegistryTimestampSchema.describe("ISO-8601 timestamp of the latest update."),
}).openapi("RegistryExtensionSummary");
export type RegistryExtensionSummary = z.infer<typeof RegistryExtensionSummarySchema>;

export const RegistryExtensionListResponseSchema = z
  .object({
    extensions: z
      .array(RegistryExtensionSummarySchema)
      .describe(
        "Matching extensions (ranked with `score` when `q` is supplied, or the full list without `score` when `q` is omitted).",
      ),
  })
  .openapi("RegistryExtensionListResponse");
export type RegistryExtensionListResponse = z.infer<typeof RegistryExtensionListResponseSchema>;

export const RegistryExtensionVersionSchema = z
  .object({
    version: SemverSchema.describe("Published semantic version."),
    contentHash: RegistryContentHashSchema,
    publishedAt: RegistryTimestampSchema.describe("ISO-8601 publish timestamp."),
  })
  .openapi("RegistryExtensionVersion");
export type RegistryExtensionVersion = z.infer<typeof RegistryExtensionVersionSchema>;

export const RegistryExtensionDetailSchema = RegistryExtensionSummarySchema.extend({
  manifest: ExtensionManifestSchema,
  readme: z.string().nullable().describe("Markdown README content, or null when absent."),
  versions: z
    .array(RegistryExtensionVersionSchema)
    .describe("Published versions of this extension."),
}).openapi("RegistryExtensionDetail");
export type RegistryExtensionDetail = z.infer<typeof RegistryExtensionDetailSchema>;

export const RegistryExtensionFilesSchema = z
  .record(ExtensionBundlePathSchema, z.string())
  .describe(
    "Map of safe relative POSIX file paths (no leading slash, backslashes, null bytes, or empty, dot, or parent segments, at most 256 characters) to UTF-8 file text.",
  );
export type RegistryExtensionFiles = z.infer<typeof RegistryExtensionFilesSchema>;

export const RegistryExtensionVersionResponseSchema = z
  .object({
    manifest: ExtensionManifestSchema,
    files: RegistryExtensionFilesSchema,
    contentHash: RegistryContentHashSchema,
  })
  .openapi("RegistryExtensionVersionResponse");
export type RegistryExtensionVersionResponse = z.infer<
  typeof RegistryExtensionVersionResponseSchema
>;

export const RegistryErrorResponseSchema = z
  .object({
    error: z.string().min(1).describe("Human-readable error message."),
  })
  .openapi("RegistryErrorResponse");
export type RegistryErrorResponse = z.infer<typeof RegistryErrorResponseSchema>;
