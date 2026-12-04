import { useEffect } from "react";
import { Spinner } from "@/components/ui/spinner";

/**
 * Shown at once on the click, while the Wrapped code and its access answer
 * load. It is the overlay's own backdrop, so the story fades in over the same
 * blurred page. Escape gives the page back. A click outside does not: the
 * story is about to open.
 */
export function WrappedOverlayLoading({ onClose }: { onClose: () => void }) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-50 flex flex-col items-center justify-center gap-3 bg-background/60 backdrop-blur-xl">
      <Spinner aria-label="Loading Swarm Wrapped" className="size-6 text-primary" />
      <p aria-hidden="true" className="font-mono text-meta text-muted-foreground">
        Unwrapping...
      </p>
    </div>
  );
}
