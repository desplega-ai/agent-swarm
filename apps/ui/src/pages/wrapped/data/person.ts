// The personal part of the Wrapped: the people picker and one person's year.

import { api } from "@/api/client";
import type { DbQueryDialect } from "@/api/types";
import type { PersonWrapped, WrappedDay, WrappedPerson } from "../types";
import { pickPersona } from "./personas";
import {
  people,
  personDaily,
  personHourly,
  personPrLinks,
  personStats,
  personValue,
} from "./queries";
import { runWrappedSql } from "./run-query";
import { busiestDay, monthTotals, summarizeHours, wrappedWindow } from "./series";

async function loadUserNames(): Promise<Map<string, string>> {
  try {
    const users = await api.listUsers();
    return new Map(users.map((user) => [user.id, user.name]));
  } catch {
    return new Map();
  }
}

/** A name for a user the users list does not have: never the raw id. */
const fallbackName = (userId: string) => `User ${userId.slice(0, 8)}`;

/** People with at least one direct ask in the year, most asks first. Throws when the query fails. */
export async function loadWrappedPeople(
  year: number,
  dialect: DbQueryDialect,
  offsetMinutes: number,
  nowMs: number,
): Promise<WrappedPerson[]> {
  const window = wrappedWindow(year, offsetMinutes, nowMs);
  const [rows, names] = await Promise.all([
    runWrappedSql(people, dialect, { from: window.from, to: window.to }),
    loadUserNames(),
  ]);
  // A failed query is not "nobody asked": the picker says it could not read.
  if (!rows) throw new Error("Swarm Wrapped could not read the people of this year");
  return rows
    .filter((row) => row.userId && row.asks > 0)
    .map((row) => ({
      userId: row.userId,
      name: names.get(row.userId) ?? fallbackName(row.userId),
      directAsks: row.asks,
    }));
}

export async function loadPersonWrapped(
  year: number,
  userId: string,
  dialect: DbQueryDialect,
  offsetMinutes: number,
  nowMs: number,
): Promise<PersonWrapped> {
  const window = wrappedWindow(year, offsetMinutes, nowMs);
  const values = { from: window.from, to: window.to, offset: offsetMinutes, user: userId };
  const [daily, hourly, stats, prRows, valueRows, names] = await Promise.all([
    runWrappedSql(personDaily, dialect, values),
    runWrappedSql(personHourly, dialect, values),
    runWrappedSql(personStats, dialect, values),
    runWrappedSql(personPrLinks, dialect, values),
    runWrappedSql(personValue, dialect, values),
    loadUserNames(),
  ]);

  // Every headline number comes from this query: without it, zeros would read as real.
  if (!daily) throw new Error("Swarm Wrapped could not read the asks of this person");
  const days: WrappedDay[] = daily.map((d) => ({ date: d.date, tasks: d.tasks }));
  const directAsks = days.reduce((total, d) => total + d.tasks, 0);
  const summary = stats?.[0] ?? null;
  const hours = hourly ? summarizeHours(hourly) : null;
  const fanOut = summary && directAsks > 0 ? summary.totalTasks / directAsks : null;
  const prLinks = prRows?.[0] ?? null;
  const nightPct = hours?.nightPct ?? null;
  const weekendPct = hours?.weekendPct ?? null;
  const topSource = summary?.topSource ?? null;

  return {
    window,
    userId,
    name: names.get(userId) ?? fallbackName(userId),
    directAsks,
    // Without the stats row, the direct asks are the only tasks known.
    totalTasks: summary?.totalTasks ?? directAsks,
    fanOut,
    asksByMonth: monthTotals(days),
    activeDays: days.filter((d) => d.tasks > 0).length,
    biggestDay: busiestDay(days),
    peakHour: hours?.peakHour ?? null,
    nightPct,
    weekendPct,
    topSource,
    agentsReached: summary?.agents ?? null,
    reposReached: summary?.repos ?? null,
    prLinks,
    slackThreads: summary?.slackThreads ?? null,
    listValueUsd: valueRows?.[0] ?? null,
    persona: pickPersona({ directAsks, nightPct, weekendPct, prLinks, topSource, fanOut }),
  };
}
