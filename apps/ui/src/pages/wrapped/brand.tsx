import { cn } from "@/lib/utils";

/** The bundled product logo (the same file the sidebar falls back to). */
export const LOGO_SRC = "/logo.png";

/**
 * The Agent Swarm logo on a small dark tile. The logo is amber line art on
 * transparent: the tile keeps it readable on the amber persona slide too.
 * Decorative: the text next to it names the product.
 */
export function BrandLogo({ size = 22, className }: { size?: number; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-grid shrink-0 place-items-center overflow-hidden rounded-[28%] bg-background",
        className,
      )}
      style={{ width: size, height: size }}
    >
      <img
        src={LOGO_SRC}
        alt=""
        draggable={false}
        width={size}
        height={size}
        className="block size-full scale-[1.18] object-cover"
      />
    </span>
  );
}
