import { Download } from "lucide-react";
import type { CSSProperties } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * Leading bright highlight plus a soft currentColor tint so the band reads on primary,
 * near-black (`bg-black text-white`), and pure white (`bg-white text-black`) buttons.
 */
const SHEEN_STYLE: CSSProperties = {
  backgroundImage:
    "linear-gradient(105deg, transparent 28%, color-mix(in srgb, white 34%, transparent) 46%, color-mix(in srgb, currentColor 18%, transparent) 55%, transparent 72%)",
};

/** The main install action of an extension. */
export function InstallButton({ onClick, className }: { onClick: () => void; className?: string }) {
  return (
    <Button
      type="button"
      className={cn("relative isolate overflow-hidden", className)}
      onClick={onClick}
    >
      {/* One sweep that reuses `shimmer-sheen` from globals.css. The keyframes own `transform`, so the span
          must not also carry a Tailwind translate class: both add up and park the band mid-button. */}
      <span
        aria-hidden="true"
        data-shimmer="ambient"
        style={SHEEN_STYLE}
        className="pointer-events-none absolute inset-0 -z-10 animate-[shimmer-sheen_3.6s_ease-in-out_infinite] motion-reduce:hidden"
      />
      <Download />
      Install
    </Button>
  );
}
