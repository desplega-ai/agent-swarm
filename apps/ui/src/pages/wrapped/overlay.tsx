import { Dialog as DialogPrimitive } from "radix-ui";
import { WrappedOverlayLoading } from "@/components/layout/wrapped-overlay-loading";
import { useWrappedAccess } from "./data";
import { WrappedStories } from "./page";

/**
 * Swarm Wrapped over the page the viewer is on: the dashboard stays behind,
 * blurred. The app shell mounts this (lazily) while `?wrapped=<year>` is in
 * the URL. Only Escape and the Close button give the page back.
 */
export default function WrappedOverlay({ year, onClose }: { year: number; onClose: () => void }) {
  const access = useWrappedAccess();
  if (access === "loading") return <WrappedOverlayLoading onClose={onClose} />;
  // No access (or the probe failed): nothing to show over the page.
  if (access !== "allowed") return null;
  return (
    <DialogPrimitive.Root open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-background/60 backdrop-blur-xl" />
        <DialogPrimitive.Content
          data-wrapped-overlay
          aria-describedby={undefined}
          className="fixed inset-0 z-50 outline-none"
          // A click outside the card never closes it: only Close and Escape do.
          onPointerDownOutside={(event) => event.preventDefault()}
          onInteractOutside={(event) => event.preventDefault()}
        >
          <DialogPrimitive.Title className="sr-only">Swarm Wrapped {year}</DialogPrimitive.Title>
          <WrappedStories year={year} variant="overlay" onClose={onClose} />
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
