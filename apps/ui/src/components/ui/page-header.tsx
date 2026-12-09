import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { ShowMore } from "@/components/shared/show-more";
import { cn } from "@/lib/utils";

/**
 * Every page description clamps to 2 lines on
 * a phone and 3 from `md` up, with "Show more". A long description no longer
 * pushes a page's tabs or content to mid-screen.
 */
function Description({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <ShowMore
      maxHeight="calc(1.25rem * var(--clamp-lines))"
      fade={false}
      className={cn("min-w-0 [--clamp-lines:2] md:[--clamp-lines:3]", className)}
    >
      <p className="text-sm leading-5 text-muted-foreground">{children}</p>
    </ShowMore>
  );
}

// PageHeader — description + action row that opens every route page in ui.
//
// Plain-string titles are NOT rendered anymore (Taras, 2026-08-06): the
// breadcrumb in the top bar already names the page, so the in-page h1 was
// pure duplication. Call sites keep passing `title` — it documents the page
// and stays the fallback for future layout changes — but only the
// description/action row reaches the DOM (the icon rode along with the
// title, so it's dropped too).
//
// ReactNode titles still render: they carry functional content the
// breadcrumb can't (status badges, back buttons, editable names).

export interface PageHeaderProps {
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  icon?: LucideIcon;
  className?: string;
}

export function PageHeader({ title, description, action, icon: Icon, className }: PageHeaderProps) {
  const titleNode =
    typeof title === "string" ? null : (
      <div className="flex items-center gap-2 min-w-0">
        {Icon ? <Icon className="h-5 w-5 text-muted-foreground shrink-0" /> : null}
        {title}
      </div>
    );

  if (!titleNode) {
    // String title (hidden) — render whatever remains, or nothing at all.
    if (!description && !action) return null;
    if (!action) {
      return <Description className={className}>{description}</Description>;
    }
    return (
      // A phone's clamped description is 2 lines plus "Show more": the action sits on its first line.
      <div className={cn("flex items-center justify-between gap-3 max-md:items-start", className)}>
        {description ? <Description>{description}</Description> : <div />}
        {/* -mt-3 centers the 44px phone button on the 20px first line. */}
        <div className={cn("flex items-center gap-2 shrink-0", description && "max-md:-mt-3")}>
          {action}
        </div>
      </div>
    );
  }

  if (!description && !action) {
    return <div className={cn("flex items-center", className)}>{titleNode}</div>;
  }

  if (description && !action) {
    return (
      <div className={cn("space-y-2", className)}>
        {titleNode}
        <Description>{description}</Description>
      </div>
    );
  }

  if (action && !description) {
    return (
      <div className={cn("flex items-center justify-between gap-3", className)}>
        {titleNode}
        <div className="flex items-center gap-2 shrink-0">{action}</div>
      </div>
    );
  }

  // both description + action — title row on top, description below
  return (
    <div className={cn("space-y-2", className)}>
      <div className="flex items-center justify-between gap-3">
        {titleNode}
        <div className="flex items-center gap-2 shrink-0">{action}</div>
      </div>
      <Description>{description}</Description>
    </div>
  );
}
