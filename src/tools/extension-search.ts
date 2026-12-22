import { ResolvedExtensionListingSchema } from "@desplega/extensions/listing";
import type { RegistryListExtensionsQuery } from "@desplega/extensions/registry";
import {
  EXTENSION_RUNTIME_OPERATION_DESCRIPTIONS,
  SHARED_STATE_GRANT_PREFIX,
} from "@desplega/extensions/runtime-operations";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { buildSkillSearchTerms } from "@/be/db/skill-search";
import {
  createToolRegistrar,
  type RequestInfo,
  swarmToolOutputSchema,
  toolErr,
  toolOk,
} from "@/tools/utils";
import { getAppUrl } from "@/utils/constants";
import { isMarketplaceEnabled } from "@/utils/env-flag";
import { proxyExtensionsApi } from "./extension-common";

const MAX_RESULTS = 20;
const MAX_TEXT = 240;
const MAX_LIST = 8;

/** What the catalog and the registry route both answer for one extension. */
const itemSchema = z.object({
  name: z.string(),
  installed: z.object({ enabled: z.boolean() }).nullable(),
  updateAvailable: z.boolean(),
  listing: ResolvedExtensionListingSchema.pick({
    title: true,
    description: true,
    category: true,
    tags: true,
    highlights: true,
    operations: true,
    needs: true,
    assets: true,
  }),
});
type Item = z.infer<typeof itemSchema>;
type Source = "built-in" | "registry";

const answerSchema = z.object({
  status: z.enum(["ok", "unavailable", "disabled"]).default("ok"),
  extensions: z.array(itemSchema),
});

const resultSchema = z.looseObject({
  name: z.string().optional(),
  title: z.string().optional(),
  description: z.string().optional(),
  source: z.enum(["built-in", "registry"]).optional(),
  installed: z.boolean().optional(),
  enabled: z.boolean().optional(),
  updateAvailable: z.boolean().optional(),
  mayDo: z.array(z.string()).optional(),
  needs: z.array(z.string()).optional(),
  link: z.string().optional(),
});

/** One line of bounded length: registry text comes from its publisher. */
function oneLine(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > MAX_TEXT ? `${line.slice(0, MAX_TEXT)}...` : line;
}

/** At most MAX_LIST entries, and the number of the others: a hidden permission must show. */
function shortList(entries: string[], linked: boolean): string[] {
  const shown = entries.slice(0, MAX_LIST).map(oneLine);
  const hidden = entries.length - shown.length;
  return hidden > 0 ? [...shown, `${hidden} more${linked ? ", see the link" : ""}`] : shown;
}

function operationText(operation: string): string {
  if (operation.startsWith(SHARED_STATE_GRANT_PREFIX)) {
    return `Use the shared state ${operation.slice(SHARED_STATE_GRANT_PREFIX.length)}`;
  }
  const descriptions: Record<string, string> = EXTENSION_RUNTIME_OPERATION_DESCRIPTIONS;
  return Object.hasOwn(descriptions, operation)
    ? (descriptions[operation] ?? operation)
    : operation;
}

function result({ name, installed, updateAvailable, listing }: Item, source: Source) {
  const linked = isMarketplaceEnabled();
  return {
    name,
    title: oneLine(listing.title),
    description: oneLine(listing.description),
    source,
    installed: installed !== null,
    enabled: installed?.enabled ?? false,
    updateAvailable,
    mayDo: shortList(listing.operations.map(operationText), linked),
    // The label only: `keys` and `integration` name configuration.
    needs: shortList(
      listing.needs.map((need) => need.label),
      linked,
    ),
    ...(linked ? { link: `${getAppUrl()}/marketplace/${name}` } : {}),
  };
}

/** How many of the words the listing holds, and a rank in which a word in the name or title counts more. */
function match({ name, listing }: Item, words: string[]) {
  const title = `${name} ${listing.title}`.toLowerCase();
  const text = [
    title,
    listing.description,
    listing.category,
    ...(listing.tags ?? []),
    ...(listing.highlights ?? []),
    ...listing.needs.map((need) => need.label),
    ...listing.assets.map((asset) => asset.name),
  ]
    .join(" ")
    .toLowerCase();
  const hits = words.filter((word) => text.includes(word)).length;
  return { hits, rank: 2 * hits + words.filter((word) => title.includes(word)).length };
}

/**
 * The best matches of both lists. The registry already searched its own list, typo-tolerant, so
 * its items all stay. A built-in extension must hold at least half of the words. Equal ranks
 * alternate between the lists, so that neither one hides the other.
 */
function bestMatches(
  lists: Record<Source, Item[]>,
  { query, category, limit }: { query?: string; category?: string; limit: number },
) {
  const words = (buildSkillSearchTerms(query ?? "") ?? []).map((word) =>
    word.toLowerCase().replace(/(?<=..)s$/, ""),
  );
  const builtIn = lists["built-in"].filter(
    (item) =>
      (!category || item.listing.category?.toLowerCase() === category.toLowerCase()) &&
      match(item, words).hits * 2 >= words.length,
  );
  const ranked = (items: Item[], source: Source) =>
    items
      .map((item) => ({ item, source, rank: match(item, words).rank }))
      .sort((a, b) => b.rank - a.rank)
      .map((entry, index) => ({ ...entry, index }));
  return [...ranked(builtIn, "built-in"), ...ranked(lists.registry, "registry")]
    .sort((a, b) => b.rank - a.rank || a.index - b.index)
    .slice(0, limit)
    .map(({ item, source }) => result(item, source));
}

function getExtensions(path: string, requestInfo: RequestInfo) {
  return proxyExtensionsApi<z.infer<typeof answerSchema>>({
    method: "GET",
    path,
    requestInfo,
    success: (body) => toolOk("Listed.", { data: answerSchema.parse(body) }),
  });
}

export const registerExtensionSearchTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "extension-search",
    {
      title: "Extension Search",
      description:
        "Search the extensions that an admin can add to this swarm: the built-in ones and the ones in the extension registry. Each result says what the extension may do, what it needs, whether it is installed, and its marketplace link. This tool installs nothing: give the link to an admin.",
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: z
        .object({
          query: z
            .string()
            .trim()
            .min(1)
            .max(200)
            .optional()
            .describe(
              "What the extension should do, in 1 to 3 keywords, for example `slack digest`. Omit it to browse.",
            ),
          category: z
            .string()
            .trim()
            .min(1)
            .max(60)
            .optional()
            .describe(
              "Only this category, for example Slack, Guardrails, Operations or Reporting.",
            ),
          limit: z
            .number()
            .int()
            .min(1)
            .max(MAX_RESULTS)
            .default(5)
            .describe("Maximum number of results."),
        })
        .strict(),
      outputSchema: swarmToolOutputSchema({
        registry: z
          .enum(["ok", "unavailable", "disabled"])
          .optional()
          .describe("When it is not `ok`, the results hold only built-in extensions."),
        extensions: z.array(resultSchema).optional(),
      }),
    },
    async ({ query, category, limit }, requestInfo) => {
      const registryQuery: RegistryListExtensionsQuery = { q: query, category, limit: MAX_RESULTS };
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(registryQuery)) {
        if (value !== undefined) params.set(key, String(value));
      }
      const marketplace = isMarketplaceEnabled();
      const [catalog, remote] = await Promise.all([
        getExtensions("/api/extensions/catalog", requestInfo),
        // Whatever goes wrong with the registry, the built-in results stay.
        // With the marketplace page off, nobody can install a registry extension: do not ask.
        marketplace
          ? getExtensions(`/api/extensions/registry?${params}`, requestInfo).catch(() => null)
          : null,
      ]);
      if (!catalog.ok || !catalog.data) return toolErr(catalog.message);
      const answered = remote?.ok && remote.data ? remote.data.status : "unavailable";
      const registry = marketplace ? answered : "disabled";
      const extensions = bestMatches(
        { "built-in": catalog.data.extensions, registry: remote?.data?.extensions ?? [] },
        { query, category, limit },
      );
      const note = marketplace
        ? {
            ok: "",
            unavailable: " Only built-in ones: the extension registry did not answer.",
            disabled: " Only built-in ones: the extension registry is turned off.",
          }[registry]
        : " The marketplace page is turned off on this swarm: an admin installs extensions in Settings, Extensions.";
      return toolOk(`Found ${extensions.length} extension(s).${note}`, {
        data: { registry, extensions },
      });
    },
  );
};
