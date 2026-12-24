import { AlertCircle, Lock } from "lucide-react";
import { lazy, Suspense } from "react";
import { CopyValueButton } from "@/components/shared/copy-value-button";
import { AlertCallout } from "@/components/ui/alert-callout";
import { Skeleton } from "@/components/ui/skeleton";
import { type ObjectFetch, useObject } from "./use-object";

// Excalidraw's fonts are self-hosted next to the page embed bundle
// (`vite.embed.config.ts`), on the origin that served this code. Set here, not
// in board-view: Excalidraw reads it while its module evaluates, before any
// statement of an importing module runs. The dev server has no copy, so it
// keeps Excalidraw's esm.sh default.
const excalidrawWindow = window as Window & { EXCALIDRAW_ASSET_PATH?: string | string[] };
if (import.meta.env.PROD && excalidrawWindow.EXCALIDRAW_ASSET_PATH === undefined) {
  excalidrawWindow.EXCALIDRAW_ASSET_PATH = `${new URL(import.meta.url).origin}/embed/v1/`;
}

// Code-split: Excalidraw and the grid editor load only when an embed shows one.
const BoardView = lazy(() => import("./board-view"));
const SheetView = lazy(() => import("./sheet-view"));

export const DEFAULT_EMBED_HEIGHT = 480;

export type ObjectEmbedProps = {
  objectId: string;
  /** CSS pixels, 160-1200 (the catalog clamps it). */
  height?: number;
  /** Grow to the remaining height of a `fill`-aware parent; `height` is then the minimum. */
  fill?: boolean;
  readOnly?: boolean;
  /** Sheet tab to open first. */
  tab?: string;
  /** Sheet window such as `B2:F20` or `Tab!B2:F20`; a tab here pins it. */
  range?: string;
  /** How to reach `/api/objects/*`; the host supplies its base URL and auth. */
  fetch: ObjectFetch;
  theme?: "light" | "dark";
};

/**
 * One board or sheet by object id, editable in place. Host-agnostic: the host
 * injects `fetch` and `theme`, so an app, a page bundle and Markdown can share it.
 */
export function ObjectEmbed({
  objectId,
  height = DEFAULT_EMBED_HEIGHT,
  fill,
  readOnly,
  tab,
  range,
  fetch,
  theme,
}: ObjectEmbedProps) {
  const { snapshot, error, refetch, markVersion } = useObject(objectId, fetch);
  const box = `w-full overflow-hidden rounded-md border bg-background${fill ? " flex-1" : ""}`;
  const size = fill ? { minHeight: height } : { height };

  if (!snapshot) {
    if (!error) return <Skeleton className={box} style={size} />;
    return (
      <AlertCallout
        tone="error"
        icon={AlertCircle}
        title="Could not load this object"
        action={<CopyValueButton value={objectId} label="Copy object id" size="icon-sm" />}
      >
        {error.message}
      </AlertCallout>
    );
  }

  const kind = snapshot.object.kind;
  // Keyed by object: a view never carries one object's scene or save target into another.
  return (
    <div className={`relative ${box}`} style={size} data-object-kind={kind}>
      {/* Absolute, so the view gets a definite height even when the box only has a min-height. */}
      <div className="absolute inset-0">
        <Suspense fallback={<Skeleton className="h-full w-full" />}>
          {kind === "board" ? (
            <BoardView
              key={snapshot.object.id}
              snapshot={snapshot}
              fetchFn={fetch}
              refetch={refetch}
              markVersion={markVersion}
              readOnly={readOnly}
              theme={theme}
            />
          ) : kind === "sheet" ? (
            <SheetView
              key={snapshot.object.id}
              snapshot={snapshot}
              fetchFn={fetch}
              refetch={refetch}
              readOnly={readOnly}
              tab={tab}
              range={range}
            />
          ) : (
            <p className="p-4 text-sm text-muted-foreground">
              Objects of kind “{kind}” have no embed view.
            </p>
          )}
        </Suspense>
      </div>
      {readOnly ? (
        <p
          className="pointer-events-none absolute top-1.5 right-1.5 z-10 flex items-center gap-1 rounded bg-background/90 px-1.5 py-0.5 text-xs text-muted-foreground shadow-sm"
          data-object-readonly=""
        >
          <Lock className="size-3" aria-hidden />
          Read-only
        </p>
      ) : null}
    </div>
  );
}
