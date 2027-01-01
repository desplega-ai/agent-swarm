import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import {
  type BrowserContext,
  type BrowserContextOptions,
  test as base,
  expect as baseExpect,
  type Page,
} from "@playwright/test";
import type { SeedManifest } from "../boot/manifest";
import { readTarget } from "../boot/policy";
import { coverageEnabled, startCoverage, stopCoverage } from "./coverage";

interface BootHandle {
  apiUrl: string;
  apiKey: string;
  dbPath: string;
  manifestPath: string;
}

interface SwarmHandle {
  apiUrl: string;
  apiKey: string;
  manifest: SeedManifest | null;
}

interface ApiFixture {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body: unknown): Promise<T>;
  put<T>(path: string, body: unknown): Promise<T>;
  patch<T>(path: string, body: unknown): Promise<T>;
  delete<T>(path: string): Promise<T>;
}

interface CleanFixture {
  assertClean(): Promise<void>;
}

/** A user's own token, for API calls and for a browser tab. */
interface UserSession {
  api: ApiFixture;
  /** Opens a tab in its own context, on a connection that holds the token. */
  open(): Promise<Page>;
}

interface TestFixtures {
  api: ApiFixture;
  /** Mints a token for the user with the operator key. */
  asUser: (userId: string) => Promise<UserSession>;
  clean: CleanFixture;
  seed: SeedManifest | null;
}

interface WorkerFixtures {
  swarm: SwarmHandle;
}

const UNROUTE_TIMEOUT_MS = 5_000;

async function raceTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function unrouteContext(context: BrowserContext): Promise<void> {
  // Drop routes before coverage stops or context.close() disposes in-flight
  // route.fetch() responses, which otherwise reject with "Response has been
  // disposed" and fail an already-green test. Bound each unrouteAll() call so a
  // wedged CDP setNetworkInterceptionPatterns during teardown cannot hit the
  // 60 s test timeout.
  for (const openPage of context.pages()) {
    if (!openPage.isClosed()) {
      await raceTimeout(openPage.unrouteAll({ behavior: "ignoreErrors" }), UNROUTE_TIMEOUT_MS);
    }
  }
  await raceTimeout(context.unrouteAll({ behavior: "ignoreErrors" }), UNROUTE_TIMEOUT_MS);
}

const packageRoot = resolve(import.meta.dirname, "..");
const tailwindFile = createRequire(import.meta.url).resolve("@tailwindcss/browser");

function requireUiUrl(): string {
  const uiUrl = process.env.E2E_UI_URL;
  if (!uiUrl) throw new Error("E2E_UI_URL was not set by global setup");
  return uiUrl;
}

async function readBootHandle(child: ChildProcessWithoutNullStreams): Promise<BootHandle> {
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });

  return new Promise((resolveHandle, reject) => {
    let stdout = "";
    const finish = () => {
      clearTimeout(timeout);
      child.stdout.off("data", onData);
      child.off("exit", onExit);
      child.off("error", onError);
    };
    const fail = (message: string) => {
      finish();
      reject(new Error(`${message}${stderr ? `\n${stderr}` : ""}`));
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      fail(`SUT boot exited before the handshake: code=${code} signal=${signal}`);
    };
    const onError = (error: Error) => {
      fail(`SUT boot could not be spawned: ${error.message}`);
    };
    const onData = (chunk: Buffer | string) => {
      stdout += chunk.toString();
      const newline = stdout.indexOf("\n");
      if (newline === -1) return;
      const line = stdout.slice(0, newline);
      try {
        const handle = JSON.parse(line) as Partial<BootHandle>;
        if (!handle.apiUrl || !handle.apiKey || !handle.dbPath || !handle.manifestPath) {
          fail(`Invalid SUT boot handshake: ${line}`);
          return;
        }
        finish();
        resolveHandle(handle as BootHandle);
      } catch {
        fail(`Invalid SUT boot handshake: ${line}`);
      }
    };
    const timeout = setTimeout(() => fail("SUT boot timed out after 90 seconds"), 90_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", onData);
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

async function waitForExit(
  child: ChildProcessWithoutNullStreams,
  timeoutMs: number,
): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return new Promise((resolveExit) => {
    const timeout = setTimeout(() => {
      child.off("exit", onExit);
      resolveExit(false);
    }, timeoutMs);
    const onExit = () => {
      clearTimeout(timeout);
      resolveExit(true);
    };
    child.once("exit", onExit);
  });
}

const CONNECTIONS_KEY = "agent-swarm-connections";

function connectionsValue(apiUrl: string, apiKey: string): string {
  return JSON.stringify({
    connections: [{ id: "conn_e2e", name: "e2e", apiUrl, apiKey }],
    activeId: "conn_e2e",
  });
}

function apiClient(apiUrl: string, apiKey: string): ApiFixture {
  const request = async <T>(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
  ) => {
    const response = await fetch(`${apiUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`${method} ${path} failed: ${response.status}`);
    return response.json() as Promise<T>;
  };
  return {
    get: <T>(path: string) => request<T>("GET", path),
    post: <T>(path: string, body: unknown) => request<T>("POST", path, body),
    put: <T>(path: string, body: unknown) => request<T>("PUT", path, body),
    patch: <T>(path: string, body: unknown) => request<T>("PATCH", path, body),
    delete: <T>(path: string) => request<T>("DELETE", path),
  };
}

export const test = base.extend<TestFixtures, WorkerFixtures>({
  // Pages load Tailwind from jsDelivr (src/pages/page-head.ts), and the CDN can refuse a CI runner.
  // Every context of this browser gets the installed package instead. The page still checks its
  // integrity hash, so a version bump there needs the same bump in package.json here.
  // Not a Playwright route: that one pauses every request, and a keepalive write is lost when the
  // page reloads. This pauses the Tailwind URL only.
  browser: [
    async ({ browser }, use) => {
      const body = await readFile(tailwindFile, "base64");
      const cdp = await browser.newBrowserCDPSession();
      cdp.on("Fetch.requestPaused", ({ requestId }) => {
        cdp
          .send("Fetch.fulfillRequest", {
            requestId,
            responseCode: 200,
            responseHeaders: [
              { name: "Access-Control-Allow-Origin", value: "*" },
              { name: "Content-Type", value: "text/javascript; charset=utf-8" },
            ],
            body,
          })
          // The page can be gone by now.
          .catch(() => undefined);
      });
      await cdp.send("Fetch.enable", {
        patterns: [{ urlPattern: "https://cdn.jsdelivr.net/npm/@tailwindcss/browser@*" }],
      });
      await use(browser);
    },
    { scope: "worker" },
  ],
  swarm: [
    async ({ browserName }, use, workerInfo) => {
      if (browserName !== "chromium") throw new Error(`Unsupported browser: ${browserName}`);
      const target = readTarget(process.env);
      if (target.mode === "remote") {
        const manifestPath = process.env.E2E_REMOTE_MANIFEST;
        await use({
          apiUrl: target.apiUrl,
          apiKey: target.apiKey,
          manifest: manifestPath
            ? (JSON.parse(await readFile(manifestPath, "utf8")) as SeedManifest)
            : null,
        });
        return;
      }
      // APP_URL puts the static UI origin on the API's CSP frame-ancestors list,
      // so the page detail view can iframe /p/:id.
      const child = spawn(
        "bun",
        [
          "boot/sut.ts",
          "--sut-env",
          `APP_URL=${requireUiUrl()}`,
          "--sut-env",
          `CORS_ALLOWED_ORIGINS=${new URL(requireUiUrl()).origin}`,
        ],
        {
          cwd: packageRoot,
          // With TEST_PARALLEL_INDEX, which Playwright sets: the worker's own API port range.
          env: { ...process.env, UI_E2E_WORKERS: String(workerInfo.config.workers) },
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      let handle: SwarmHandle;
      try {
        const boot = await readBootHandle(child);
        handle = {
          ...boot,
          manifest: JSON.parse(await readFile(boot.manifestPath, "utf8")) as SeedManifest,
        };
      } catch (error) {
        child.kill("SIGKILL");
        throw error;
      }

      if (process.env.E2E_DEBUG) {
        console.error(`[ui-e2e] worker ${workerInfo.parallelIndex} api=${handle.apiUrl}`);
      }

      await use(handle);

      child.stdin.end();
      // stopSut waits up to 5 s for the API's SIGTERM shutdown before it SIGKILLs it.
      // The outer budget must outlast that window, or the boot child dies mid-stop
      // and leaves the API process behind.
      if (!(await waitForExit(child, 12_000))) {
        child.kill("SIGKILL");
        await waitForExit(child, 5_000);
      }
    },
    { scope: "worker" },
  ],
  // Only the test's own page is measured. Pages a test opens in a new context or tab are not.
  page: async ({ page }, use) => {
    if (coverageEnabled) await startCoverage(page);
    try {
      await use(page);
    } finally {
      await unrouteContext(page.context());
      if (coverageEnabled) await stopCoverage(page);
    }
  },
  // biome-ignore lint/correctness/noEmptyPattern: Playwright parses the destructuring pattern to resolve fixture dependencies
  baseURL: async ({}, use) => {
    await use(requireUiUrl());
  },
  storageState: async ({ swarm }, use) => {
    const uiUrl = requireUiUrl();
    const localStorage = [
      {
        name: CONNECTIONS_KEY,
        value: connectionsValue(swarm.apiUrl, swarm.apiKey),
      },
      {
        // A fresh profile opens the sessions v2 first-run guide, a modal dialog that
        // blocks every click on /sessions. "off" is what "Don't show again" stores.
        name: "agent-swarm-sessions-v2-guide",
        value: "off",
      },
      ...(swarm.manifest
        ? [
            {
              name: `swarm:v1:${swarm.apiUrl}:current-user`,
              value: swarm.manifest.user.id,
            },
            {
              // The self-hosted feedback dialog opens for an admin-like user as soon as a
              // failed task exists (the seed has one) and it aria-hides the whole app.
              // A fresh dismissal keeps it closed for 30 days.
              name: `swarm:feedback-popup:v1:${swarm.apiUrl}:${swarm.manifest.user.id}`,
              value: JSON.stringify({
                version: 1,
                lastSubmittedAt: null,
                lastDismissedAt: new Date().toISOString(),
                submissionCount: 0,
              }),
            },
            {
              // The GitHub star nudge is a persistent toast once the seed has 5+ tasks.
              // It sits at the bottom of the viewport and covers the phone composer's
              // Start session button. "1" is what its close button stores.
              name: `swarm:v1:${swarm.apiUrl}:github-star-nudge:${swarm.manifest.user.id}:done`,
              value: "1",
            },
            // Swarm Wrapped opens by itself once per person and year in its season
            // (December 1 to January 7) and its overlay covers the whole dashboard.
            // "1" is what the first open stores. January shows the year before.
            ...[new Date().getFullYear(), new Date().getFullYear() - 1].map((year) => ({
              name: `swarm:v1:${swarm.apiUrl}:wrapped-auto-open:${year}:${swarm.manifest?.user.id}`,
              value: "1",
            })),
          ]
        : []),
    ];
    await use({
      cookies: [],
      origins: [
        {
          // The origin must match the static UI server before the first page loads.
          origin: uiUrl,
          localStorage,
        },
      ],
    });
  },
  seed: async ({ swarm }, use) => {
    await use(swarm.manifest);
  },
  clean: [
    async ({ page, swarm }, use) => {
      // Global setup exports E2E_UI_URL for its static server too, so the fixture
      // cannot tell a user-provided UI from the static build; the marker can.
      const remoteFrameError =
        process.env.E2E_REMOTE_STATIC_UI === "1"
          ? `Framing '${swarm.apiUrl}/' violates the following Content Security Policy directive: "frame-ancestors`
          : undefined;
      const consoleErrors: string[] = [];
      const failedApiResponses: string[] = [];
      page.on("console", (message) => {
        if (message.type() !== "error") return;
        const source = message.location().url;
        // Known gap: the browser SDK injected into /p/:id probes /@swarm/config, which
        // the pages API does not serve (401). The embedded page preview logs it on
        // every load. Drop the ignore once the API answers that route for pages.
        if (source.endsWith("/@swarm/config")) return;
        // A prestarted remote API cannot add the random static UI origin to its
        // frame-ancestors policy. The pages flow still opens the page directly.
        if (remoteFrameError && message.text().startsWith(remoteFrameError)) return;
        consoleErrors.push(source ? `${message.text()} (${source})` : message.text());
      });
      page.on("response", (response) => {
        const url = new URL(response.url());
        if (!url.pathname.startsWith("/api")) return;
        if (process.env.E2E_DEBUG) {
          console.error(`[ui-e2e] ${response.status()} ${response.url()}`);
        }
        if (response.status() >= 400) {
          failedApiResponses.push(`${response.status()} ${response.url()}`);
        }
      });

      await use({
        assertClean: async () => {
          baseExpect(
            { consoleErrors, failedApiResponses },
            "Expected no browser console errors or failed API responses",
          ).toEqual({ consoleErrors: [], failedApiResponses: [] });
        },
      });
    },
    { auto: true },
  ],
  api: async ({ swarm }, use) => {
    await use(apiClient(swarm.apiUrl, swarm.apiKey));
  },
  asUser: async ({ api, browser, storageState, swarm }, use) => {
    const contexts: BrowserContext[] = [];
    const tokenPaths: string[] = [];
    await use(async (userId) => {
      const path = `/api/users/${userId}/mcp-tokens`;
      const { plaintext, token } = await api.post<{ plaintext: string; token: { id: string } }>(
        path,
        { label: "ui-e2e" },
      );
      tokenPaths.push(`${path}/${token.id}`);
      return {
        api: apiClient(swarm.apiUrl, plaintext),
        open: async () => {
          const state = storageState as Exclude<BrowserContextOptions["storageState"], string>;
          const context = await browser.newContext({
            storageState: {
              cookies: [],
              origins: (state?.origins ?? []).map(({ origin, localStorage }) => ({
                origin,
                localStorage: localStorage.map((entry) =>
                  entry.name === CONNECTIONS_KEY
                    ? { name: entry.name, value: connectionsValue(swarm.apiUrl, plaintext) }
                    : entry,
                ),
              })),
            },
          });
          contexts.push(context);
          return context.newPage();
        },
      };
    });
    for (const context of contexts) {
      await unrouteContext(context);
      await context.close();
    }
    // A test can have revoked the token itself.
    for (const path of tokenPaths) await api.delete(path).catch(() => undefined);
  },
});

export { expect } from "@playwright/test";
