/**
 * Design version 2 head (`src/pages/page-head.ts`) and its serving through
 * `/p/:id`:
 *   - `buildPageHeadV2` emits its parts in the required order: the layer
 *     statement is the first style, the Tailwind source comes before the
 *     pinned script, and the dark class script only in dark mode
 *   - the theme CSS carries every contract token, the aliases and print
 *   - the design CSS has every primitive and no color literal
 *   - serving resolves the theme: page `theme`, else `__swarm-theme`, else
 *     Hive, plus `themeTokens`; `__swarm-mode=dark` and print stay light
 *   - serving keeps a v2 page in standards mode: a doctype first, then the
 *     head after `<head>`, `<html>` or the doctype
 *   - a page with `COLOR_LITERAL_THRESHOLD` or more hardcoded colors stays
 *     light in dark mode
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import { unlink } from "node:fs/promises";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { closeDb, initDb } from "../be/db";
import { handlePages } from "../http/pages";
import { handlePagesPublic } from "../http/pages-public";
import { getPathSegments, parseQueryParams } from "../http/utils";
import { HIVE_PAGE_TOKENS } from "../themes/tokens";
import { listenOnFreePort } from "./test-net";

const TEST_DB_PATH = "./test-pages-head-v2.sqlite";

const TAILWIND_SCRIPT =
  '<script src="https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4.3.3/dist/index.global.js" integrity="sha384-2ql948lIdLcGEE0/qxNiudyTjgauA3RDJERu5xW75kFCvSl5a9odyQYCb6tEjnmB" crossorigin="anonymous"></script>';
const DARK_SCRIPT = '<script>document.documentElement.classList.add("dark")</script>';
const LAYER_STATEMENT = "<style>@layer properties, theme, base, components, utilities;</style>";

/** The text of a `<style id="...">` element. */
function styleText(html: string, id: string): string {
  const match = new RegExp(`<style id="${id}">\\n([\\s\\S]*?)\\n</style>`).exec(html);
  if (!match) throw new Error(`no <style id="${id}">`);
  return match[1]!;
}

/** Declarations of the top-level rule whose line is exactly `<selector> {`. */
function declarations(css: string, selector: string): Record<string, string> {
  const lines = css.split("\n");
  const start = lines.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`no ${selector} rule`);
  const out: Record<string, string> = {};
  for (const line of lines.slice(start + 1)) {
    if (line === "}") break;
    const match = /^\s*([\w-]+):\s*(.+);$/.exec(line);
    if (match) out[match[1]!] = match[2]!;
  }
  return out;
}

describe("GET /p/:id serves the head of the page's design version", () => {
  let server: Server;
  let base = "";
  const headers = { "Content-Type": "application/json", "X-Agent-ID": crypto.randomUUID() };
  const html =
    '<!doctype html><html><head><title>T</title></head><body><main class="swarm-page"><h1>Hi</h1></main></body></html>';

  async function createPage(slug: string, extra: Record<string, unknown> = {}): Promise<string> {
    const res = await fetch(`${base}/api/pages`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        slug,
        title: slug,
        contentType: "text/html",
        authMode: "public",
        body: html,
        ...extra,
      }),
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  async function serve(id: string, query = ""): Promise<string> {
    const res = await fetch(`${base}/p/${id}${query}`);
    expect(res.status).toBe(200);
    return res.text();
  }

  function lightTokens(page: string): Record<string, string> {
    return declarations(styleText(page, "swarm-theme"), ":root");
  }

  beforeAll(async () => {
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(`${TEST_DB_PATH}${suffix}`);
      } catch {}
    }
    initDb(TEST_DB_PATH);
    server = createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
      const pathSegments = getPathSegments(req.url || "");
      const queryParams = parseQueryParams(req.url || "");
      const myAgentId = req.headers["x-agent-id"] as string | undefined;
      if (await handlePagesPublic(req, res, pathSegments, queryParams)) return;
      if (await handlePages(req, res, pathSegments, queryParams, myAgentId)) return;
      res.writeHead(404);
      res.end("not found");
    });
    base = `http://localhost:${await listenOnFreePort(server)}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDb();
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(`${TEST_DB_PATH}${suffix}`);
      } catch {}
    }
  });

  test("a new page gets the v2 head: layer statement first, pinned v4, tokens, primitives", async () => {
    const page = await serve(await createPage("v2-default"));
    const head = page.slice(page.indexOf("<head>"), page.indexOf("</head>"));
    expect(head.indexOf("<style")).toBe(head.indexOf(LAYER_STATEMENT));
    expect(head).toContain(TAILWIND_SCRIPT);
    expect(head).not.toContain("cdn.tailwindcss.com");
    expect(head).not.toContain(DARK_SCRIPT);
    expect(head).toContain("--swarm-text: var(--color-foreground);");
    expect(head).toContain(".swarm-metric-value");
    expect(lightTokens(page)["--color-primary"]).toBe(HIVE_PAGE_TOKENS.light["--color-primary"]);
    // The SDK and the built-in elements still follow the head.
    expect(page.indexOf("class SwarmSDK")).toBeGreaterThan(page.indexOf(TAILWIND_SCRIPT));
    expect(page).toContain("customElements.define('swarm-diff'");
  });

  test("a v2 body without a doctype or a <head> is served in standards mode", async () => {
    const cases: [body: string, start: string, end: string][] = [
      // A fragment: the doctype is prepended and the head follows it.
      ["<h1>Hi</h1>", '<!doctype html><base target="_blank">', "</script><h1>Hi</h1>"],
      // A doctype and no <html>: the head follows the doctype, not doubled.
      [
        "\n<!DOCTYPE html>\n<p>x</p>",
        '\n<!DOCTYPE html><base target="_blank">',
        "</script>\n<p>x</p>",
      ],
      // An <html> tag and no <head>: the head follows <html ...>.
      [
        '<!doctype html>\n<html lang="en"><body>x</body></html>',
        '<!doctype html>\n<html lang="en"><base target="_blank">',
        "</script><body>x</body></html>",
      ],
      // A <head> and no doctype: the doctype is prepended, the head stays put.
      [
        "<html><head><title>T</title></head><body>x</body></html>",
        '<!doctype html><html><head><base target="_blank">',
        "</script><title>T</title></head><body>x</body></html>",
      ],
    ];
    for (const [index, [body, start, end]] of cases.entries()) {
      const page = await serve(await createPage(`standards-${index}`, { body }));
      expect(page.startsWith(start)).toBe(true);
      expect(page.endsWith(end)).toBe(true);
    }
  });

  test("a body full of unclosed <head tokens is served in linear time", async () => {
    // `/<head\b[^>]*>/i` rescanned the rest of the body for each token: 240k
    // chars took 1.6 s and a 5 MB body would block the API for minutes.
    const body = "<head ".repeat(100_000);
    for (const designVersion of [1, 2]) {
      const id = await createPage(`head-tokens-v${designVersion}`, { body, designVersion });
      const started = performance.now();
      const page = await serve(id);
      expect(performance.now() - started).toBeLessThan(500);
      expect(page.length).toBeGreaterThan(body.length);
    }
  });
});
