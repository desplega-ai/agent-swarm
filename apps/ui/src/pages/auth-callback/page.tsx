/** SPIKE (auth-server): the redirect target of the auth server. Outside the app shell. */
import { useEffect, useRef, useState } from "react";
import { HiveLoadingScreen } from "@/components/shared/hive-loading-screen";
import { finishOidcLogin } from "@/lib/oidc-login";

export default function AuthCallbackPage() {
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return; // the code is single use (StrictMode runs effects twice)
    started.current = true;
    finishOidcLogin(window.location.search)
      // A full load: every provider re-reads the stored connection.
      .then((next) => window.location.replace(next))
      .catch((err: unknown) => setError(err instanceof Error ? err.message : "Sign-in failed."));
  }, []);

  if (!error) return <HiveLoadingScreen fullPage />;
  return (
    <div className="flex h-screen flex-col items-center justify-center gap-3 p-6 text-center">
      <h1 className="text-lg font-semibold">Sign-in failed</h1>
      <p className="text-sm text-muted-foreground">{error}</p>
      <a className="text-sm underline" href="/">
        Try again
      </a>
    </div>
  );
}
