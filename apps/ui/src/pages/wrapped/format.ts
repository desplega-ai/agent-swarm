/** Number and date formats shared by the slides and the receipt. */

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

/** `81,750`. */
export function fmtInt(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

/** `$96,600`. */
export function fmtUsd(n: number): string {
  return `$${fmtInt(n)}`;
}

/** A big number split for a count-up: `186B` is `{ value: 186, unit: "B" }`. */
export function compactParts(n: number): { value: number; decimals: number; unit: string } {
  for (const [size, unit] of [
    [1e12, "T"],
    [1e9, "B"],
    [1e6, "M"],
    [1e3, "K"],
  ] as const) {
    if (n >= size) {
      const value = n / size;
      const decimals = value < 10 ? 1 : 0;
      return { value: Number(value.toFixed(decimals)), decimals, unit };
    }
  }
  return { value: Math.round(n), decimals: 0, unit: "" };
}

/** `186B`, `863M`, `1.2K`. */
export function fmtCompact(n: number): string {
  const { value, decimals, unit } = compactParts(n);
  return `${value.toFixed(decimals)}${unit}`;
}

/** `$104.5K`. */
export function fmtUsdCompact(n: number): string {
  return `$${fmtCompact(n)}`;
}

/** `13x`, `1.6x`. */
export function fmtMultiple(n: number): string {
  return `${n < 10 ? n.toFixed(1).replace(/\.0$/, "") : Math.round(n)}x`;
}

/** `15:00`. */
export function fmtHour(hour: number): string {
  return `${String(hour).padStart(2, "0")}:00`;
}

export function monthName(index: number): string {
  return MONTHS[index] ?? "";
}

/** 0 = Monday. */
export function weekdayName(index: number): string {
  return WEEKDAYS[index] ?? "";
}

/** `2026-11-09` to `Nov 9`. */
export function fmtDay(date: string): string {
  const [, month, day] = date.split("-").map(Number);
  return `${monthName((month ?? 1) - 1).slice(0, 3)} ${day}`;
}

/** `Jan 1 to Dec 3`: the window end is exclusive, so the last day is the day before `to`. */
export function fmtWindow(from: string, to: string): string {
  const start = new Date(from);
  const end = new Date(new Date(to).getTime() - 1);
  const day = (d: Date) => `${monthName(d.getMonth()).slice(0, 3)} ${d.getDate()}`;
  return `${day(start)} to ${day(end)}`;
}

/** The first letter of a name, for an avatar. */
export function initial(name: string): string {
  return name.trim().charAt(0).toUpperCase() || "?";
}
