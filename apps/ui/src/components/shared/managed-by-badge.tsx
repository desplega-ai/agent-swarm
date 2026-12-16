import { Package } from "lucide-react";
import { Link } from "react-router-dom";
import type { ManagedBy } from "../../api/types";
import { useCanSeeHref } from "../../lib/command-palette/routes-context";
import { extensionHref } from "../../lib/managed-assets";
import { Badge } from "../ui/badge";

/**
 * The extension that owns an asset, as an outline chip that opens the extension.
 * Renders nothing for an unmanaged asset or an older API. Pass `asLink={false}`
 * inside a row that is itself a link, so no link nests in another. A role
 * that cannot see the extension page gets the chip without the link.
 */
export function ManagedByBadge({
  managedBy,
  asLink = true,
}: {
  managedBy: ManagedBy | null | undefined;
  asLink?: boolean;
}) {
  const canSeeHref = useCanSeeHref();
  if (!managedBy) return null;
  const label = `Managed by extension ${managedBy.extensionName}`;
  const href = extensionHref(managedBy.extensionId);
  // The extension name is an identifier: keep its case.
  const className = "max-w-48 font-mono normal-case";
  if (!asLink || !canSeeHref(href)) {
    return (
      <Badge
        variant="outline"
        size="tag"
        title={label}
        data-testid="managed-by-badge"
        className={className}
      >
        <Package aria-hidden="true" />
        <span className="sr-only">Managed by extension </span>
        <span className="truncate">{managedBy.extensionName}</span>
      </Badge>
    );
  }
  return (
    <Badge variant="outline" size="tag" asChild>
      <Link
        to={href}
        aria-label={label}
        title={label}
        data-testid="managed-by-badge"
        // A list row opens the asset on click. This chip opens the extension instead.
        onClick={(event) => event.stopPropagation()}
        className={`${className} hover:bg-accent`}
      >
        <Package aria-hidden="true" />
        <span className="truncate">{managedBy.extensionName}</span>
      </Link>
    </Badge>
  );
}
