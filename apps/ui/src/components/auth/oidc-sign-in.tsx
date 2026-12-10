/** SPIKE (auth-server): send a browser without a session to the swarm's auth server. */
import { type ReactNode, useEffect, useState } from "react";
import { HiveLoadingScreen } from "@/components/shared/hive-loading-screen";
import {
  activeOidcSession,
  fetchOidcConfig,
  refreshActiveOidcSession,
  signInApiUrl,
  startOidcLogin,
} from "@/lib/oidc-login";

/**
 * Renders `fallback` (the key-based setup flow) only when this build names no
 * API to sign in to, or that API trusts no auth server. Otherwise the browser
 * leaves for the auth server and comes back on `/auth/callback`.
 */
export function OidcSignIn({ next, fallback }: { next: string; fallback: ReactNode }) {
  const apiUrl = activeOidcSession()?.apiUrl ?? signInApiUrl();
  const [useFallback, setUseFallback] = useState(!apiUrl);

  useEffect(() => {
    if (!apiUrl) return;
    let cancelled = false;
    void (async () => {
      const config = await fetchOidcConfig(apiUrl);
      if (cancelled) return;
      if (!config) return setUseFallback(true);
      try {
        await startOidcLogin(apiUrl, config, next);
      } catch {
        if (!cancelled) setUseFallback(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [apiUrl, next]);

  return useFallback ? fallback : <HiveLoadingScreen fullPage />;
}

/** Keeps the access token fresh while a signed-in tab is open. */
export function OidcTokenRefresher() {
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      const active = activeOidcSession();
      if (!active) return;
      const wait = Math.max(active.session.expiresAt - Date.now() - 60_000, 5_000);
      timer = setTimeout(() => {
        void refreshActiveOidcSession().then((ok) => {
          if (ok) schedule();
        });
      }, wait);
    };
    schedule();
    return () => clearTimeout(timer);
  }, []);
  return null;
}
