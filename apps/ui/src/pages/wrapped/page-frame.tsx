import { ArrowLeft } from "lucide-react";
import { useId } from "react";
import { Link } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { BrandLogo } from "./brand";

/** Honeycomb cell radius of the edge pattern, in px. */
const R = 26;
const W = Math.sqrt(3) * R;
const H = 3 * R;
/**
 * One tile of a pointy-top honeycomb: one whole cell, plus the vertical edge
 * that the two cells of the next row share. Every other edge comes from the
 * neighbouring tiles.
 */
const TILE = `M${W / 2} 0 L${W} ${R / 2} V${R * 1.5} L${W / 2} ${R * 2} L0 ${R * 1.5} V${R / 2} Z M${W / 2} ${R * 2} V${H}`;

/**
 * What the full-screen page shows around the story card: a honeycomb that is
 * faint, a little out of focus, and visible only near the window edges (the centre stays clear for the card), and
 * a quiet title bar. Decoration plus one link back to the dashboard.
 */
export function PageFrame({ year, swarmName }: { year: number; swarmName: string | null }) {
  const id = useId();
  return (
    <>
      <svg
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 size-full text-foreground/[0.06] blur-[1.5px] [mask-image:radial-gradient(ellipse_at_center,transparent_58%,black_100%)]"
      >
        <defs>
          <pattern id={id} width={W} height={H} patternUnits="userSpaceOnUse">
            <path d={TILE} fill="none" stroke="currentColor" strokeWidth={1} />
          </pattern>
        </defs>
        <rect width="100%" height="100%" fill={`url(#${id})`} />
      </svg>
      <header className="absolute inset-x-0 top-0 z-10 flex h-14 items-center justify-between px-5">
        <div className="flex min-w-0 items-center gap-2.5 text-sm">
          <BrandLogo size={24} />
          <span className="font-semibold">Swarm Wrapped</span>
          <span className="font-mono font-semibold text-primary">{year}</span>
          {swarmName ? (
            <span className="truncate text-muted-foreground max-sm:hidden">· {swarmName}</span>
          ) : null}
        </div>
        <Button asChild variant="ghost" size="sm" className="text-muted-foreground">
          <Link to="/">
            <ArrowLeft />
            <span className="max-sm:sr-only">Dashboard</span>
          </Link>
        </Button>
      </header>
    </>
  );
}
