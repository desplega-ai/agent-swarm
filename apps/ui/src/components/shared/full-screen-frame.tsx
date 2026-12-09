import { ExternalLink, Minimize2 } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { Link } from "react-router-dom";
import { HeaderIconButton } from "@/components/shared/header-icon-button";
import { cn } from "@/lib/utils";

/**
 * `?mode=full` for apps and pages: a slim bar (title, open chromeless in a new
 * tab, exit) over the content, which sits in one rounded panel on the canvas
 * like the dashboard's own page inset. Phones drop the frame and go full-bleed,
 * as the dashboard does.
 */
export function FullScreenFrame({
  title,
  icon,
  meta,
  exitTo,
  chromelessHref,
  className,
  children,
  ...props
}: Omit<ComponentProps<"div">, "title"> & {
  title: string;
  icon?: ReactNode;
  /** Muted text after the title (a page's auth mode). */
  meta?: ReactNode;
  /** The same view without `?mode=full`. */
  exitTo: string;
  /** The same view with `?mode=chromeless`, opened in a new tab. */
  chromelessHref: string;
  children: ReactNode;
}) {
  return (
    <div
      className={cn("fixed inset-0 z-50 flex flex-col bg-canvas md:px-2 md:pb-2", className)}
      data-testid="full-screen-frame"
      {...props}
    >
      <div className="flex h-10 shrink-0 items-center justify-between gap-3 px-3 md:px-1">
        <div className="flex min-w-0 items-center gap-2 text-sm">
          {icon}
          <span className="truncate font-medium">{title}</span>
          {meta ? (
            <span className="font-mono text-[10px] text-muted-foreground">{meta}</span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <HeaderIconButton asChild label="Open chromeless in a new tab">
            <a href={chromelessHref} target="_blank" rel="noreferrer">
              <ExternalLink className="size-3.5" />
            </a>
          </HeaderIconButton>
          <HeaderIconButton asChild label="Exit full screen">
            <Link to={exitTo}>
              <Minimize2 className="size-3.5" />
            </Link>
          </HeaderIconButton>
        </div>
      </div>
      <div
        className="flex min-h-0 flex-1 flex-col overflow-hidden border-t border-border bg-background md:rounded-xl md:border md:shadow-xs"
        data-testid="full-screen-frame-body"
      >
        {children}
      </div>
    </div>
  );
}
