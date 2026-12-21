import type { ReactNode } from "react";

/** One titled block of the extension page, with an optional count next to the title. */
export function Block({
  title,
  count,
  children,
}: {
  title: string;
  count?: number;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="flex items-baseline gap-2 text-base font-medium">
        {title}
        {count !== undefined ? (
          <span className="text-sm font-normal text-muted-foreground">{count}</span>
        ) : null}
      </h2>
      {children}
    </section>
  );
}
