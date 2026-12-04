import { cn } from "@/lib/utils";

/** The bundled product logo (the same file the sidebar falls back to). */
export const LOGO_SRC = "/logo.png";

/**
 * The Agent Swarm logo, transparent. The file is amber line art: `ink` draws
 * it in the text color through a mask instead, for the amber slide where
 * amber on amber cannot be read. Decorative: the text next to it names the
 * product.
 */
export function BrandLogo({
  size = 22,
  ink = false,
  className,
}: {
  size?: number;
  /** Draw the logo in the current text color. */
  ink?: boolean;
  className?: string;
}) {
  const box = { width: size, height: size };
  if (ink) {
    const mask = `url(${LOGO_SRC}) center / 118% no-repeat`;
    return (
      <span
        aria-hidden="true"
        className={cn("inline-block shrink-0 bg-current", className)}
        style={{ ...box, mask, WebkitMask: mask }}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className={cn("inline-grid shrink-0 place-items-center overflow-hidden", className)}
      style={box}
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
