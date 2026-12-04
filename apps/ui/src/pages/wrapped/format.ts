/** Number and date formats shared by the slides and the receipt. */

import { modelDisplayName } from "../../lib/model-vendor";
import type { ModelEra } from "./types";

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

/**
 * A time zone as a place: "Europe/Madrid" is "Madrid time", "America/Argentina/Buenos_Aires"
 * is "Buenos Aires time". A zone with no place ("UTC", "Etc/GMT+1") stays as it is.
 */
export function zonePlace(zone: string): string {
  const parts = zone.split("/");
  if (parts.length < 2 || parts[0] === "Etc") return parts[parts.length - 1] ?? zone;
  return `${(parts[parts.length - 1] ?? zone).replaceAll("_", " ")} time`;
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

/** `Jun`, or `Jun to Oct`. Months are 1 to 12. */
export function fmtMonthSpan(fromMonth: number, toMonth: number): string {
  const short = (m: number) => monthName(m - 1).slice(0, 3);
  return fromMonth === toMonth ? short(fromMonth) : `${short(fromMonth)} to ${short(toMonth)}`;
}

/** `Jun to Oct, Claude Opus 4.7 era`, or `Mar, mixed era` when no model led. */
export function eraTitle(era: ModelEra): string {
  const who = era.model ? `${modelDisplayName(era.model)} era` : "mixed era";
  return `${fmtMonthSpan(era.fromMonth, era.toMonth)}, ${who}`;
}

/** How an award number reads. */
export type AwardUnit = "pct" | "count" | "days" | "tokens" | "ratio" | "usd";

/** `31%`, `1,204`, `186B`, `3.4`, `$12.5K`. */
export function fmtAwardValue(unit: AwardUnit, value: number): string {
  switch (unit) {
    case "pct":
      return `${Math.round(value)}%`;
    case "tokens":
      return fmtCompact(value);
    case "ratio":
      return value < 10 ? value.toFixed(1).replace(/\.0$/, "") : fmtInt(value);
    case "usd":
      return value < 10_000 ? fmtUsd(value) : fmtUsdCompact(value);
    default:
      return fmtInt(value);
  }
}
