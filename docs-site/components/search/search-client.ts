import { createContentHighlighter, type SortedResult } from "fumadocs-core/search";
import type { SearchClient } from "fumadocs-core/search/client";

export interface SearchRequest {
  id: number;
  /** An empty query only loads the index. */
  query: string;
}

/** A result before the highlight. `content` is the indexed markdown. */
export type SearchHit = Pick<SortedResult, "id" | "url" | "type" | "content" | "breadcrumbs">;

export type SearchResponse = { id: number } & ({ hits: SearchHit[] } | { error: string });

interface Waiter {
  resolve: (hits: SearchHit[]) => void;
  reject: (error: Error) => void;
}

let worker: Worker | undefined;
let nextId = 0;
const waiters = new Map<number, Waiter>();

function getWorker(): Worker {
  if (worker) return worker;
  // A classic worker: the Turbopack worker loader calls importScripts, which a module worker lacks.
  const created = new Worker(new URL("./search.worker.ts", import.meta.url));
  created.addEventListener("message", (event: MessageEvent<SearchResponse>) => {
    const waiter = waiters.get(event.data.id);
    if (!waiter) return;
    waiters.delete(event.data.id);
    if ("error" in event.data) waiter.reject(new Error(event.data.error));
    else waiter.resolve(event.data.hits);
  });
  created.addEventListener("error", (event) => {
    // The worker script did not load or it crashed. The next query starts a new worker.
    for (const waiter of waiters.values()) {
      waiter.reject(new Error(event.message || "search worker failed"));
    }
    waiters.clear();
    created.terminate();
    if (worker === created) worker = undefined;
  });
  worker = created;
  return created;
}

function request(query: string): Promise<SearchHit[]> {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    waiters.set(id, { resolve, reject });
    getWorker().postMessage({ id, query } satisfies SearchRequest);
  });
}

/** Downloads and loads the index before the first keystroke. */
export function warmSearch() {
  request("").catch(() => {});
}

export const workerSearchClient: SearchClient = {
  async search(query) {
    const hits = await request(query);
    const highlighter = createContentHighlighter(query);
    return hits.map((hit) => ({ ...hit, content: highlighter.highlightMarkdown(hit.content) }));
  },
};
