// The personal part of the Wrapped: the people picker and one person's year.

import { api } from "@/api/client";
import type { DbQueryDialect, MediaIcon } from "@/api/types";
import type { PersonWrapped, WrappedDay, WrappedPerson } from "../types";
import { pickPersona } from "./personas";
import {
  people,
  personAttachments,
  personDaily,
  personHourly,
  personSources,
  personStats,
  personValue,
} from "./queries";
import { runWrappedSql } from "./run-query";
import {
  busiestDay,
  monthTotals,
  summarizeHours,
  topSource,
  windowDays,
  wrappedWindow,
} from "./series";

interface UserCard {
  name: string;
  avatar: MediaIcon | null;
}

async function loadUsers(): Promise<Map<string, UserCard>> {
  try {
    const users = await api.listUsers();
    return new Map(
      users.map((user) => [user.id, { name: user.name, avatar: user.avatar ?? null }]),
    );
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
  const [rows, users] = await Promise.all([
    runWrappedSql(people, dialect, { from: window.from, to: window.to }),
    loadUsers(),
  ]);
  // A failed query is not "nobody asked": the picker says it could not read.
  if (!rows) throw new Error("Swarm Wrapped could not read the people of this year");
  return rows
    .filter((row) => row.userId && row.asks > 0)
    .map((row) => ({
      userId: row.userId,
      name: users.get(row.userId)?.name ?? fallbackName(row.userId),
      directAsks: row.asks,
      avatar: users.get(row.userId)?.avatar ?? null,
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
  const [daily, hourly, stats, sources, attachments, valueRows, users] = await Promise.all([
    runWrappedSql(personDaily, dialect, values),
    runWrappedSql(personHourly, dialect, values),
    runWrappedSql(personStats, dialect, values),
    runWrappedSql(personSources, dialect, values),
    runWrappedSql(personAttachments, dialect, values),
    runWrappedSql(personValue, dialect, values),
    loadUsers(),
  ]);

  // Every headline number comes from this query: without it, zeros would read as real.
  if (!daily) throw new Error("Swarm Wrapped could not read the asks of this person");
  const days: WrappedDay[] = daily.map((d) => ({ date: d.date, tasks: d.tasks }));
  const directAsks = days.reduce((total, d) => total + d.tasks, 0);
  const summary = stats?.[0] ?? null;
  const hours = hourly ? summarizeHours(hourly) : null;
  const fanOut = summary && directAsks > 0 ? summary.totalTasks / directAsks : null;
  const attached = attachments?.[0] ?? null;
  const top = sources ? topSource(sources) : null;
  const activeDays = days.filter((d) => d.tasks > 0).length;
  const facts = {
    directAsks,
    // Without the stats row, the direct asks are the only tasks known.
    totalTasks: summary?.totalTasks ?? directAsks,
    fanOut,
    activeDays,
    biggestDay: busiestDay(days),
    peakHour: hours?.peakHour ?? null,
    nightPct: hours?.nightPct ?? null,
    earlyPct: hours?.earlyPct ?? null,
    weekendPct: hours?.weekendPct ?? null,
    agentsReached: summary?.agents ?? null,
    reposReached: summary?.repos ?? null,
    prLinks: attached?.prLinks ?? null,
    slackThreads: summary?.slackThreads ?? null,
  };

  return {
    window,
    userId,
    name: users.get(userId)?.name ?? fallbackName(userId),
    ...facts,
    asksByMonth: monthTotals(days),
    delivered: attached?.delivered ?? null,
    topSource: top?.source ?? null,
    listValueUsd: valueRows?.[0] ?? null,
    persona: pickPersona({
      ...facts,
      windowDays: windowDays(window),
      slackPct: top ? top.slackPct : null,
    }),
  };
}
