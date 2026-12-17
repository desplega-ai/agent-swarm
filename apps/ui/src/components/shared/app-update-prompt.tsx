import { RefreshCw } from "lucide-react";
import { type ComponentType, lazy, useEffect, useSyncExternalStore } from "react";
import type { createBrowserRouter } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  appUpdateText,
  BUILD_ID_META_NAME,
  isChunkLoadError,
  parseVersionManifest,
  VERSION_FILE_PATH,
} from "@/lib/app-version";

const CHECK_INTERVAL_MS = 5 * 60_000;
/** Focus and visibility events can fire in bursts; one fetch per window is enough. */
const MIN_CHECK_GAP_MS = 30_000;

/** A newer deploy is live; `version` is null when its manifest does not say. */
type PendingUpdate = { version: string | null };

let pendingUpdate: PendingUpdate | null = null;
let lastCheckAt = 0;
const listeners = new Set<() => void>();

function setPendingUpdate(next: PendingUpdate) {
  if (pendingUpdate?.version === next.version) return;
  pendingUpdate = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The pending dashboard update, or null while this tab runs the deployed build. */
export function usePendingAppUpdate(): PendingUpdate | null {
  return useSyncExternalStore(subscribe, () => pendingUpdate);
}

/** The pending-update line for this tab, e.g. "Dashboard update: v2.19.6 → v2.20.0". */
export function pendingAppUpdateText(update: PendingUpdate): string {
  return appUpdateText(__APP_VERSION__, update.version);
}

function runningBuildId(): string | null {
  if (typeof document === "undefined") return null;
  return (
    document.querySelector<HTMLMetaElement>(`meta[name="${BUILD_ID_META_NAME}"]`)?.content || null
  );
}

function reloadPage() {
  window.location.reload();
}

async function fetchDeployedManifest() {
  try {
    const res = await fetch(`${VERSION_FILE_PATH}?t=${Date.now()}`, { cache: "no-store" });
    if (!res.ok) return null;
    return parseVersionManifest(await res.json());
  } catch {
    // Offline, or a host that answers /version.json with HTML: no signal.
    return null;
  }
}

async function checkForNewVersion(running: string) {
  const now = Date.now();
  if (now - lastCheckAt < MIN_CHECK_GAP_MS) return;
  lastCheckAt = now;
  const manifest = await fetchDeployedManifest();
  if (manifest && manifest.buildId !== running) setPendingUpdate({ version: manifest.version });
}

/**
 * Called when a chunk of this build failed to load. The failure itself is proof
 * that a newer deploy replaced this one, so the update is pending even before
 * the version check below says which version is live.
 */
export function reportStaleChunk() {
  if (!pendingUpdate) setPendingUpdate({ version: null });
  const running = runningBuildId();
  if (running) void checkForNewVersion(running);
}

type AppRouter = Pick<ReturnType<typeof createBrowserRouter>, "subscribe" | "state">;

/**
 * Polls `/version.json` on focus, on tab show, and every few minutes, and
 * turns Vite's `vite:preloadError` into a pending update. While an update is
 * pending, the next route change loads the new build with a full page load
 * of the target URL. It never reloads mid-page: the user decides when.
 */
export function AppUpdateWatcher({ router }: { router: AppRouter }) {
  useEffect(() => {
    let { location } = router.state;
    // The router commits the new location, then this full-loads it.
    return router.subscribe((state) => {
      const from = location;
      location = state.location;
      if (!pendingUpdate) return;
      // Only a new path is a page change: filters and tabs rewrite the search
      // params in place, and a reload there would drop what the user typed.
      if (from.pathname === location.pathname) return;
      reloadPage();
    });
  }, [router]);

  useEffect(() => {
    const onPreloadError = () => reportStaleChunk();
    window.addEventListener("vite:preloadError", onPreloadError);

    const running = runningBuildId();
    if (!running) {
      return () => window.removeEventListener("vite:preloadError", onPreloadError);
    }

    const check = () => {
      if (document.visibilityState === "visible") void checkForNewVersion(running);
    };
    const interval = window.setInterval(check, CHECK_INTERVAL_MS);
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      window.removeEventListener("vite:preloadError", onPreloadError);
      window.clearInterval(interval);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, []);

  return null;
}

/** The health popover's top row while an update is pending: what changes, and a reload. */
export function AppUpdateNotice() {
  const update = usePendingAppUpdate();
  if (!update) return null;
  return (
    <div className="flex items-center justify-between gap-3 rounded-md border border-status-pending/40 bg-status-pending/10 px-3 py-2">
      <div className="min-w-0">
        <p className="text-sm font-medium">{pendingAppUpdateText(update)}</p>
        <p className="text-xs text-muted-foreground">Applies when you open another page.</p>
      </div>
      <Button size="xs" variant="outline" onClick={reloadPage} className="shrink-0">
        <RefreshCw aria-hidden="true" />
        Reload
      </Button>
    </div>
  );
}

/** Inline notice rendered in place of a page whose chunk is gone after a deploy. */
export function StaleVersionNotice() {
  return (
    <div className="flex min-h-[60vh] items-center justify-center p-6">
      <Card className="w-full max-w-md">
        <CardContent className="space-y-4 p-8 text-center">
          <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-status-info/10">
            <RefreshCw className="h-7 w-7 text-status-info" />
          </div>
          <div>
            <h2 className="text-lg font-semibold">New version available</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              The dashboard was updated since you opened it. Reload to open this page.
            </p>
          </div>
          <Button onClick={reloadPage} className="gap-1.5">
            <RefreshCw className="h-4 w-4" />
            Reload
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}

/**
 * `React.lazy` for routes. When the route's chunk belongs to a build that is no
 * longer deployed, it renders `StaleVersionNotice` inside the app shell and
 * marks the update pending instead of throwing to the error boundary. Other
 * import errors still throw.
 */
// biome-ignore lint/suspicious/noExplicitAny: mirrors React.lazy's own constraint
export function lazyRoute<T extends ComponentType<any>>(load: () => Promise<{ default: T }>) {
  return lazy(() =>
    load().catch((error: unknown) => {
      if (!isChunkLoadError(error)) throw error;
      reportStaleChunk();
      return { default: StaleVersionNotice as unknown as T };
    }),
  );
}
