// Pure time formatting for deferral cards, shared by `defer-task` and the
// channel renderers. Kept apart from the tool so Slack rendering does not load
// the tool's module graph.

export function isValidTimezone(zone: unknown): zone is string {
  if (typeof zone !== "string" || !zone) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** Date/time parts of `date` as rendered in IANA zone `tz`. */
function partsInTz(date: Date, tz: string) {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
    hourCycle: "h23",
  });
  const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
  // Map each local date to UTC midnight so consecutive dates stay one day apart across DST.
  const calendarDate = new Date(0);
  calendarDate.setUTCFullYear(Number(parts.year), Number(parts.month) - 1, Number(parts.day));
  return {
    dayNumber: calendarDate.getTime() / 86_400_000,
    month: parts.month!,
    day: parts.day!,
    hour: parts.hour!,
    minute: parts.minute!,
    abbreviation: parts.timeZoneName!,
  };
}

/**
 * "today"/"tomorrow" or "MM-dd" plus "HH:MM", both computed in `tz`.
 * Falls back to UTC (parts still computed correctly) if `tz` is not a valid
 * IANA zone — the caller decides whether to label the fallback.
 */
export function formatDeferralDateTime(
  target: Date,
  now: Date,
  tz: string,
  labelZone = false,
): { date: string; time: string } {
  const zone = isValidTimezone(tz) ? tz : "UTC";
  const t = partsInTz(target, zone);
  // Minute precision: this string is read by a human deciding whether to wait,
  // and the wake-up is scheduler-polled anyway, so seconds were false precision.
  const time = `${t.hour}:${t.minute}${labelZone ? ` ${t.abbreviation}` : ""}`;
  const daysAhead = t.dayNumber - partsInTz(now, zone).dayNumber;
  if (daysAhead === 0) return { date: "today", time };
  if (daysAhead === 1) return { date: "tomorrow", time };
  return { date: `${t.month}-${t.day}`, time };
}

export const DEFAULT_DEFERRAL_WAITING = "Working on it with {who}. Next update by {when}.";
export const DEFAULT_DEFERRAL_CHECKING = "Next update by {when}.";
const placeholders = ["who", "when", "time", "date", "tz"];

export function validateDeferralTemplate(value: unknown): string | null {
  if (typeof value !== "string") return "A deferral template must be text";
  for (const match of value.matchAll(/\{([^{}]*)\}/g)) {
    if (!placeholders.includes(match[1]!)) return `Unknown deferral placeholder: ${match[0]}`;
  }
  return /[{}]/.test(value.replace(/\{[^{}]*\}/g, ""))
    ? "Unmatched brace in deferral template"
    : null;
}

interface DeferralCard {
  waitingOn?: string;
  statusText?: string;
  deferralTemplate?: string;
  deferralTimezone?: string;
  deferralDefaultTimezone?: string;
  deferredUntil?: string;
}

/** All three surfaces use the same calendar days, clock and literal substitutions. */
export function renderDeferralCard(card: DeferralCard, now = new Date()) {
  if (!card.deferralTemplate || !card.deferredUntil) return null;
  const target = new Date(card.deferredUntil);
  if (!Number.isFinite(target.getTime())) return null;
  const zone = isValidTimezone(card.deferralTimezone) ? card.deferralTimezone : "UTC";
  const day = formatDeferralDateTime(target, now, zone);
  const date =
    day.date === "today" || day.date === "tomorrow"
      ? day.date
      : new Intl.DateTimeFormat("en-US", { timeZone: zone, month: "short", day: "numeric" }).format(
          target,
        );
  const zoneFormatter = new Intl.DateTimeFormat(zone.startsWith("Europe/") ? "en-GB" : "en-US", {
    timeZone: zone,
    timeZoneName: "short",
  });
  const tz = zoneFormatter
    .formatToParts(target)
    .find((part) => part.type === "timeZoneName")!.value;
  const defaultZone = new Intl.DateTimeFormat("en-US", {
    timeZone: isValidTimezone(card.deferralDefaultTimezone) ? card.deferralDefaultTimezone : "UTC",
  }).resolvedOptions().timeZone;
  const when = [
    date === "today" ? "" : date,
    day.time,
    zoneFormatter.resolvedOptions().timeZone === defaultZone ? "" : tz,
  ]
    .filter(Boolean)
    .join(" ");
  const values: Record<string, string> = {
    who: card.waitingOn ?? "",
    when,
    date,
    time: day.time,
    tz,
  };
  const text = card.statusText
    ? `${card.statusText} Next update by ${when}.`
    : card.deferralTemplate.replace(/\{([^{}]+)\}/g, (token, key: string) => values[key] ?? token);
  return { text, who: card.waitingOn ?? null, by: when };
}
