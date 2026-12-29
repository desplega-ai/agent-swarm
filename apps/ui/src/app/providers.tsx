import { createSyncStoragePersister } from "@tanstack/query-sync-storage-persister";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PersistQueryClientProvider } from "@tanstack/react-query-persist-client";
import { MotionConfig } from "motion/react";
import { type ReactNode, useEffect } from "react";
import { invalidateFavoriteQueries } from "@/api/hooks/use-favorites";
import { useWhoamiRefetchOnRefusal } from "@/components/layout/use-access-check";
import { TooltipProvider } from "@/components/ui/tooltip";
import { CurrentUserProvider } from "@/contexts/current-user-context";
import { ConfigContext, useConfigProvider } from "@/hooks/use-config";
import { ThemeProvider } from "@/hooks/use-theme";
import { bindAllUsersScopeCache } from "@/lib/all-users-scope";
import { isLocalWebAuth } from "@/lib/deployment-config";
import {
  PERSIST_THROTTLE_MS,
  restorePersistedCache,
  shouldPersistQuery,
} from "./query-persistence";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // No app-wide poll: a query that shows live state opts in with `LIVE_POLL_MS`.
      staleTime: 2000,
      gcTime: 1000 * 60 * 60 * 24,
      retry: 2,
    },
  },
});

const localStoragePersister =
  typeof window === "undefined"
    ? undefined
    : createSyncStoragePersister({
        key: "agent-swarm-query-cache-v1",
        storage: window.localStorage,
        // Each write serializes the whole persisted cache on the main thread.
        throttleTime: PERSIST_THROTTLE_MS,
        deserialize: restorePersistedCache,
      });

/** Follows a role change on any route, Setup included (`useWhoamiRefetchOnRefusal`). */
function WhoamiRefetchOnRefusal() {
  useWhoamiRefetchOnRefusal();
  return null;
}

function ConfigProvider({ children }: { children: ReactNode }) {
  const value = useConfigProvider();
  return <ConfigContext.Provider value={value}>{children}</ConfigContext.Provider>;
}

// `IdentityGate` lives in `RootLayout` (the configured app shell), so the
// identity modal never pops over the `/setup` onboarding flow.
export function Providers({ children }: { children: ReactNode }) {
  // The "All users" scope changes what every list and page returns. A change
  // in this tab or another drops this tab's cached results.
  useEffect(() => bindAllUsersScopeCache(queryClient), []);
  const content = (
    // `reducedMotion="user"`: every motion/react animation (animated icons
    // included) drops transform/movement for prefers-reduced-motion users
    // while keeping opacity fades — "gentler, not zero" (DESIGN.md § Motion).
    <MotionConfig reducedMotion="user">
      <ThemeProvider>
        <ConfigProvider>
          <WhoamiRefetchOnRefusal />
          <CurrentUserProvider>
            <TooltipProvider>{children}</TooltipProvider>
          </CurrentUserProvider>
        </ConfigProvider>
      </ThemeProvider>
    </MotionConfig>
  );

  if (!localStoragePersister || isLocalWebAuth) {
    return <QueryClientProvider client={queryClient}>{content}</QueryClientProvider>;
  }

  return (
    <PersistQueryClientProvider
      client={queryClient}
      // A fast reload can restore entity lists written before the last star toggle.
      onSuccess={() => invalidateFavoriteQueries(queryClient)}
      persistOptions={{
        buster: `ui-${__APP_VERSION__}`,
        maxAge: 1000 * 60 * 60 * 6,
        persister: localStoragePersister,
        dehydrateOptions: { shouldDehydrateQuery: shouldPersistQuery },
      }}
    >
      {content}
    </PersistQueryClientProvider>
  );
}
