// When the Wrapped shows, in the viewer's local time.

/** The last day of January that still belongs to the season. */
const SEASON_LAST_JANUARY_DAY = 7;
const DECEMBER = 11;
const JANUARY = 0;

/** True from December 1 to January 7: the sidebar item and the home banner show. */
export function isWrappedSeason(now: Date): boolean {
  const month = now.getMonth();
  return month === DECEMBER || (month === JANUARY && now.getDate() <= SEASON_LAST_JANUARY_DAY);
}

/** The year to review: the current year in December, the previous year otherwise. */
export function wrappedYear(now: Date): number {
  return now.getMonth() === DECEMBER ? now.getFullYear() : now.getFullYear() - 1;
}
