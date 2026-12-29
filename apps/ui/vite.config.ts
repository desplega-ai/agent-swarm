import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { devNotes } from "./dev-notes/vite-plugin.ts";

const packageJson = JSON.parse(
  fs.readFileSync(path.resolve(import.meta.dirname, "../../package.json"), "utf8"),
) as {
  version?: string;
};

/**
 * The agent-fs version this release pins (`bun run bump:agent-fs` keeps the
 * file in step with the compose files and the chart). The dashboard compares
 * the connected agent-fs server to it. Null when the file is not there.
 */
function pinnedAgentFsVersion(): string | null {
  try {
    const source = fs.readFileSync(
      path.resolve(import.meta.dirname, "../../src/commands/onboard/agent-fs-version.ts"),
      "utf8",
    );
    return /export const AGENT_FS_VERSION = "([^"]+)"/.exec(source)?.[1] ?? null;
  } catch {
    return null;
  }
}

/** Plausible site script id of the hosted dashboard (app.agent-swarm.dev). */
const DEFAULT_PLAUSIBLE_SCRIPT_ID = "aDF5FACknjhykIUMd6n_a";

/**
 * Plausible analytics, injected into index.html at build time only when
 * `VITE_PLAUSIBLE_ANALYTICS=1` (or `true`) is set. Our Vercel production
 * project sets it; self-hosted and local builds ship with no analytics script.
 * `VITE_PLAUSIBLE_SCRIPT_ID` picks the Plausible site (the `pa-<id>.js` part
 * of the snippet) so a second deployment, such as the public demo, reports to
 * its own site instead of the hosted dashboard's.
 */
function plausibleAnalytics(): Plugin {
  const flag = (process.env.VITE_PLAUSIBLE_ANALYTICS ?? "").trim().toLowerCase();
  const enabled = flag === "1" || flag === "true";
  const scriptId =
    (process.env.VITE_PLAUSIBLE_SCRIPT_ID ?? "").trim() || DEFAULT_PLAUSIBLE_SCRIPT_ID;
  return {
    name: "plausible-analytics",
    transformIndexHtml() {
      if (!enabled) return [];
      return [
        {
          tag: "script",
          attrs: { async: true, src: `https://plausible.io/js/pa-${scriptId}.js` },
          injectTo: "head",
        },
        {
          tag: "script",
          children:
            "window.plausible=window.plausible||function(){(plausible.q=plausible.q||[]).push(arguments)},plausible.init=plausible.init||function(i){plausible.o=i||{}};plausible.init()",
          injectTo: "head",
        },
      ];
    },
  };
}

/**
 * Stamps a build id into index.html (`<meta name="app-build-id">`) and writes
 * it to `version.json`, so an open tab can tell that a newer UI is deployed
 * (`src/components/shared/app-update-prompt.tsx`). The id hashes the
 * content-hashed asset names, so a redeploy with an identical bundle keeps the
 * same id and open tabs are not told to reload for nothing.
 */
function buildVersionManifest(): Plugin {
  let buildId: string | null = null;
  return {
    name: "build-version-manifest",
    apply: "build",
    transformIndexHtml: {
      order: "post",
      handler(_html, ctx) {
        if (!ctx.bundle) return [];
        const assetNames = Object.keys(ctx.bundle)
          .filter((name) => name.endsWith(".js") || name.endsWith(".css"))
          .sort();
        buildId = createHash("sha256").update(assetNames.join("\n")).digest("hex").slice(0, 16);
        return [
          { tag: "meta", attrs: { name: "app-build-id", content: buildId }, injectTo: "head" },
        ];
      },
    },
    writeBundle(options) {
      if (!buildId || !options.dir) return;
      // `version` lets the prompt name the jump (v<running> → v<deployed>).
      const manifest = { buildId, version: packageJson.version ?? null };
      fs.writeFileSync(path.join(options.dir, "version.json"), `${JSON.stringify(manifest)}\n`);
    },
  };
}

const allowedHosts =
  process.env.VITE_ALLOWED_HOSTS === "*"
    ? true
    : process.env.VITE_ALLOWED_HOSTS?.split(",").map((host) => host.trim());

/** Build-time globals, shared with the `<swarm-object>` build (`vite.embed.config.ts`). */
export const sharedDefine = {
  __APP_VERSION__: JSON.stringify(packageJson.version ?? "0.0.0"),
  __AGENT_FS_VERSION__: JSON.stringify(pinnedAgentFsVersion()),
};

export const sharedAlias = { "@": path.resolve(import.meta.dirname, "./src") };

export default defineConfig({
  plugins: [react(), tailwindcss(), plausibleAnalytics(), buildVersionManifest(), devNotes()],
  // `bun run ui:dev` points a cold start at a private optimizer cache (scripts/ui-dev). Unset,
  // Vite's default `node_modules/.vite` applies.
  cacheDir: process.env.VITE_CACHE_DIR || undefined,
  define: sharedDefine,
  resolve: {
    alias: sharedAlias,
  },
  server: {
    port: 5274,
    allowedHosts,
    proxy: {
      "/api": {
        target: process.env.VITE_PROXY_TARGET || "http://localhost:3013",
        changeOrigin: true,
        secure: false,
        ws: true,
      },
      "/health": {
        target: process.env.VITE_PROXY_TARGET || "http://localhost:3013",
        changeOrigin: true,
      },
      "/status": {
        target: process.env.VITE_PROXY_TARGET || "http://localhost:3013",
        changeOrigin: true,
      },
      // Page bodies and the page Browser SDK proxy, for a dashboard whose API URL is this
      // dev server's origin (`bun run ui:dev`): the page frame and its cookie stay same-origin.
      // A regex key: a plain "/p" prefix would also catch the dashboard's /pages routes.
      "^/p/": {
        configure: (proxy) => {
          if (
            process.env.VITE_LOCAL_WEB_AUTH === "true" ||
            process.env.VITE_LOCAL_WEB_AUTH === "1"
          ) {
            proxy.on("proxyRes", (response) => {
              const original = response.headers["content-security-policy"];
              response.headers["content-security-policy"] = [
                ...(Array.isArray(original) ? original : original ? [original] : []),
                "sandbox allow-scripts allow-forms allow-popups",
              ];
            });
          }
        },
        target: process.env.VITE_PROXY_TARGET || "http://localhost:3013",
        changeOrigin: true,
      },
      "/@swarm/": {
        target: process.env.VITE_PROXY_TARGET || "http://localhost:3013",
        changeOrigin: true,
      },
    },
  },
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          // A group also takes what its modules import, so the higher priorities keep code of
          // the first load out of the chunks that only some pages load.
          groups: [
            { name: "vendor-recharts", test: /node_modules[\\/]recharts[\\/]/, priority: 2 },
            { name: "vendor-xyflow", test: /node_modules[\\/]@xyflow[\\/]react[\\/]/, priority: 2 },
            // Everything the entry imports, in one file instead of one per set of pages using it.
            { name: "initial", tags: ["$initial"], priority: 1 },
            { name: "vendor-monaco", test: /node_modules[\\/]@?monaco-editor[\\/]/ },
            { name: "vendor-ag-grid", test: /node_modules[\\/]ag-grid-(community|react)[\\/]/ },
          ],
        },
      },
    },
  },
});
