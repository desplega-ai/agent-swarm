import { gzipSync } from "node:zlib";
import { createFromSource } from "fumadocs-core/search/server";
import { source } from "@/lib/source";

const search = createFromSource(source, {
  // No query sorts by a field. Without the sort data the index is 20% smaller.
  sort: { enabled: false },
});

// Built one time at build time and served from the CDN. The browser downloads
// this index and runs each query in a Web Worker (components/search), so a
// keystroke makes no network request.
export const dynamic = "force-static";
export const revalidate = false;

export async function GET() {
  const index = JSON.stringify(await search.export());
  // The index is about 25 MB of JSON. Vercel fails the build when a prerendered
  // response is larger than 20 MB, so the body is gzip (about 5 MB). The worker
  // decompresses it. The content type keeps a CDN from compressing it again.
  return new Response(gzipSync(index), {
    headers: { "Content-Type": "application/gzip" },
  });
}
