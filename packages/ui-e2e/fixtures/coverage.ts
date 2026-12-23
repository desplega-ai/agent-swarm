import { readFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import type { CDPSession, Page } from "@playwright/test";
import { CoverageReport, type CoverageReportOptions } from "monocart-coverage-reports";

// Dashboard line coverage, on when UI_E2E_COVERAGE=1 (CI sets it). The page fixture records
// V8 JS coverage per test and adds it to a cache that every worker shares. Global teardown
// turns the cache into coverage/lcov.info for this shard. The report job merges the shards.
export const coverageEnabled = process.env.UI_E2E_COVERAGE === "1";

const packageRoot = resolve(import.meta.dirname, "..");
const repoRoot = resolve(packageRoot, "../..");
const distDir = resolve(repoRoot, "apps/ui/dist");
export const coverageDir = resolve(packageRoot, "coverage");

const options: CoverageReportOptions = {
  name: "Dashboard (Playwright)",
  outputDir: coverageDir,
  baseDir: repoRoot,
  reports: [["lcovonly", { file: "lcov.info" }]],
  logging: "error",
  // Workers share the cache; only global setup clears it.
  cleanCache: false,
  // Sourcemap paths come back relative to the bundle; keep dashboard sources only.
  sourceFilter: (sourcePath) => !sourcePath.includes("node_modules") && /\.tsx?$/.test(sourcePath),
  sourcePath: (filePath) => {
    const match = /(?:^|\/)src\//.exec(filePath);
    return match ? `apps/ui/${filePath.slice(match.index + match[0].length - 4)}` : filePath;
  },
  // Read maps from the build on disk instead of over HTTP.
  sourceMapResolver: async (url, defaultResolver) => {
    const { pathname } = new URL(url);
    const path = resolve(distDir, pathname.replace(/^\/+/, ""));
    if (!path.startsWith(`${distDir}${sep}`)) return defaultResolver(url);
    try {
      return JSON.parse(await readFile(path, "utf8"));
    } catch {
      return defaultResolver(url);
    }
  },
};

export function coverageReport(): CoverageReport {
  return new CoverageReport(options);
}

// The bundle's own chunks. Vendor chunks (the codeSplitting groups in apps/ui/vite.config.ts) map to
// node_modules only.
function isDashboardChunk(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const { pathname } = new URL(url);
  return (
    pathname.startsWith("/assets/") && pathname.endsWith(".js") && !pathname.includes("vendor-")
  );
}

// What `page.coverage` does, minus one thing: it also copies the text of every script, vendor
// chunks included, out of the browser. That took an eighth of the time of a test.
const sessions = new WeakMap<Page, CDPSession>();
const sources = new Map<string, Promise<string>>();

export async function startCoverage(page: Page): Promise<void> {
  const session = await page.context().newCDPSession(page);
  sessions.set(page, session);
  // V8 counts the blocks inside a function only with the debugger on. Without it, a called
  // function comes back as covered from its first line to its last.
  await session.send("Debugger.enable");
  await session.send("Debugger.setSkipAllPauses", { skip: true });
  await session.send("Profiler.enable");
  await session.send("Profiler.startPreciseCoverage", { callCount: true, detailed: true });
}

function sourceOf(url: string): Promise<string> {
  const source = sources.get(url) ?? fetch(url).then((response) => response.text());
  sources.set(url, source);
  return source;
}

// Coverage never fails a test: a closed page or a cache write error only loses that test's data.
export async function stopCoverage(page: Page): Promise<void> {
  try {
    const coverage = await sessions.get(page)?.send("Profiler.takePreciseCoverage");
    const chunks = coverage?.result.filter((entry) => isDashboardChunk(entry.url)) ?? [];
    // A test that never loaded the dashboard has nothing to add.
    if (chunks.length === 0) return;
    await coverageReport().add(
      await Promise.all(
        chunks.map(async (entry) => ({ ...entry, source: await sourceOf(entry.url) })),
      ),
    );
  } catch (error) {
    console.warn(`[ui-e2e] coverage not recorded: ${String(error)}`);
  }
}
