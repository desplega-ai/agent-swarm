import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** Short facts on one line, set apart by space instead of a separator character. Falsy items are skipped. */
export function MetaItems({ items, className }: { items: ReactNode[]; className?: string }) {
  const facts = items.filter(
    (item) => item !== null && item !== undefined && item !== false && item !== "",
  );
  if (facts.length === 0) return null;
  return (
    <span className={cn("flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5", className)}>
      {facts.map((fact, index) => (
        // Facts are positional and never reorder, so the index is a stable key.
        <span key={index} className="min-w-0 truncate">
          {fact}
        </span>
      ))}
    </span>
  );
}
