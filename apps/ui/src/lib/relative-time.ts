import { parseUTCDate } from "./utils";

/**
 * Compact relative-time formatter optimized for dense tables (identities,
 * events, audit logs).
 *
 *   < 1m     → "just now"
 *   < 60m    → "4m ago"
 *   < 24h    → "2h ago"
 *   < 7d     → "3d ago"
 *   ≥ 7d     → "May 18"  (or "May 18, 2024" if not current year)
 *
 * Pair with the absolute timestamp on hover (use a Tooltip wrapping the
 * formatted value with the raw ISO string in TooltipContent).
 */
export function formatRelative(dateInput: string | Date): string {
  const d = typeof dateInput === "string" ? parseUTCDate(dateInput) : dateInput;
  const now = Date.now();
  const diffMs = now - d.getTime();
  const diffSec = Math.floor(diffMs / 1000);

  const diffMin = Math.floor(diffSec / 60);
  // Under a minute: "0m ago" (30-59 s) read as a different age than "just now".
  if (diffMin < 1) return "just now";
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return `${diffDay}d ago`;

  const sameYear = d.getUTCFullYear() === new Date().getUTCFullYear();
  return d.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: sameYear ? undefined : "numeric",
    timeZone: "UTC",
  });
}

/**
 * `formatRelative` under a day, then the date with its time ("Oct 29, 10:30 AM"):
 * rows a few minutes apart on an older day still read differently.
 */
export function formatRecentOrStamp(dateInput: string | Date): string {
  const d = typeof dateInput === "string" ? parseUTCDate(dateInput) : dateInput;
  if (Date.now() - d.getTime() < 24 * 3_600_000) return formatRelative(d);
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: d.getFullYear() === new Date().getFullYear() ? undefined : "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}
