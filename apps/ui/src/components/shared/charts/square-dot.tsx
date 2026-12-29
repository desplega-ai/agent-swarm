interface SquareDotProps {
  /** Recharts sets these on the element passed as `dot`. */
  cx?: number;
  cy?: number;
  index?: number;
  stroke?: string;
  points?: readonly { y?: number | null }[];
  /** Mark only a point with no neighbour: a line never draws it, so it would vanish. */
  isolatedOnly?: boolean;
}

/** The square mark of a Recharts line or area: `dot={<SquareDot />}`. */
export function SquareDot({ cx, cy, index = 0, stroke, points, isolatedOnly }: SquareDotProps) {
  if (cx == null || cy == null) return null;
  const drawn = (at: number) => points?.[at]?.y != null;
  if (isolatedOnly && (!points || drawn(index - 1) || drawn(index + 1))) return null;
  return <rect x={cx - 2.5} y={cy - 2.5} width={5} height={5} fill={stroke} />;
}
