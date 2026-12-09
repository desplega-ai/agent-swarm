import { lazy, Suspense } from "react";
import { useSearchParams } from "react-router-dom";
import { isDemoMode } from "@/lib/deployment-config";
import { WrappedOverlayLoading } from "./wrapped-overlay-loading";

const WrappedOverlay = lazy(() => import("@/pages/wrapped/overlay"));

/** The search params the overlay owns: all leave the URL when it closes. */
const OWN_PARAMS = ["wrapped", "s", "user", "persona"];

/**
 * Opens Swarm Wrapped over the current page while `?wrapped=<year>` is in the
 * URL. The Wrapped code loads only then.
 */
export function WrappedOverlayHost() {
  const [searchParams, setSearchParams] = useSearchParams();
  const value = searchParams.get("wrapped");
  if (isDemoMode || !value || !/^\d{4}$/.test(value)) return null;
  const close = () =>
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        for (const key of OWN_PARAMS) next.delete(key);
        return next;
      },
      { replace: true },
    );
  return (
    <Suspense fallback={<WrappedOverlayLoading onClose={close} />}>
      <WrappedOverlay year={Number(value)} onClose={close} />
    </Suspense>
  );
}
