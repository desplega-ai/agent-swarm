// Runs docs search off the main thread. The index is about 25 MB of JSON and
// one query can take more than 100 ms, so neither must block typing.
//
// This file must not import a fumadocs search client. Those clients bundle the
// markdown highlighter, and its entity decoder reads `document`, which a worker
// does not have. The main thread applies the highlight (see search-client.ts).
import { type AnyOrama, create, getByID, load, type RawData, search } from "@orama/orama";
import type { SearchHit, SearchRequest, SearchResponse } from "./search-client";

const MAX_RESULTS = 60;
const MAX_RESULTS_PER_PAGE = 8;

let index: Promise<AnyOrama> | undefined;

/** Downloads the index that `app/api/search/route.ts` builds, one time for each page load. */
function loadIndex(): Promise<AnyOrama> {
  index ??= (async () => {
    const response = await fetch("/api/search");
    if (!response.ok) throw new Error(`search index request failed with status ${response.status}`);
    if (!response.body) throw new Error("search index response has no body");
    // The route serves gzip bytes. See the comment there.
    const json = response.body.pipeThrough(new DecompressionStream("gzip"));
    const data = (await new Response(json).json()) as RawData;
    const db = create({ schema: { _: "string" }, language: "english" });
    load(db, data);
    return db;
  })();
  // A failed download must not stay cached. The next query tries again.
  index.catch(() => {
    index = undefined;
  });
  return index;
}

// Same query as `searchAdvanced` in fumadocs-core: match on content, group the hits by page.
async function runSearch(query: string): Promise<SearchHit[]> {
  const db = await loadIndex();
  if (query.length === 0) return [];
  const result = await search(db, {
    term: query,
    properties: ["content"],
    limit: MAX_RESULTS,
    groupBy: { properties: ["page_id"], maxResult: MAX_RESULTS_PER_PAGE },
  });

  const hits: SearchHit[] = [];
  for (const group of result.groups ?? []) {
    const pageId = String(group.values[0]);
    const page = getByID(db, pageId);
    if (!page) continue;
    hits.push({
      id: pageId,
      type: "page",
      content: page.content,
      breadcrumbs: page.breadcrumbs,
      url: page.url,
    });
    for (const hit of group.result) {
      if (hit.document.type === "page") continue;
      hits.push({
        id: String(hit.document.id),
        type: hit.document.type,
        content: hit.document.content,
        breadcrumbs: hit.document.breadcrumbs,
        url: hit.document.url,
      });
    }
  }
  return hits.slice(0, MAX_RESULTS);
}

let pending: SearchRequest | undefined;
let draining = false;

function reply(message: SearchResponse) {
  self.postMessage(message);
}

async function drain() {
  while (pending) {
    const request = pending;
    pending = undefined;
    try {
      reply({ id: request.id, hits: await runSearch(request.query) });
    } catch (error) {
      reply({ id: request.id, error: error instanceof Error ? error.message : String(error) });
    }
    // Let the queued keystrokes arrive, so that only the newest one runs.
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  draining = false;
}

self.addEventListener("message", (event: MessageEvent<SearchRequest>) => {
  // A newer query replaces one that has not started.
  if (pending) reply({ id: pending.id, hits: [] });
  pending = event.data;
  if (draining) return;
  draining = true;
  setTimeout(drain, 0);
});
