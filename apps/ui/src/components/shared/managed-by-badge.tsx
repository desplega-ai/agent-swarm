import { Package } from "lucide-react";
import { Link } from "react-router-dom";
import type { ManagedBy } from "../../api/types";
import { extensionHref } from "../../lib/managed-assets";
import { Badge } from "../ui/badge";

/**
 * The extension that owns an asset, as an outline chip that opens the extension.
 * Renders nothing for an unmanaged asset or an older API. Pass `asLink={false}`
 * inside a row that is itself a link, so no link nests in another.
 */
export function ManagedByBadge({
  managedBy,
  asLink = true,
}: {
  managedBy: ManagedBy | null | undefined;
  asLink?: boolean;
}) {
  if (!managedBy) return null;
  const label = `Managed by extension ${managedBy.extensionName}`;
  if (!asLink) {
    return (
      <Badge
        variant="outline"
        size="tag"
        title={label}
        data-testid="managed-by-badge"
        className="max-w-48"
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
        to={extensionHref(managedBy.extensionId)}
        aria-label={label}
        title={label}
        data-testid="managed-by-badge"
        // A list row opens the asset on click. This chip opens the extension instead.
        onClick={(event) => event.stopPropagation()}
        className="max-w-48 hover:bg-accent"
      >
        <Package aria-hidden="true" />
        <span className="truncate">{managedBy.extensionName}</span>
      </Link>
    </Badge>
  );
}
