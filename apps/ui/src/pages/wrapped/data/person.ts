// The personal part of the Wrapped: the people picker and one person's year.

import type { DbQueryDialect } from "@/api/types";
import type { PersonWrapped, WrappedDay, WrappedPerson } from "../types";
import { pickPersonAwards, withoutAwarded } from "./awards";
import { buildExtras, sourceTotals } from "./chapters";
import { personaMix, pickPersona, teamSignals } from "./personas";
import {
  people,
  personAttachments,
  personDaily,
  personHourly,
  personStats,
  personValue,
  type ViewerZone,
  zoneParam,
} from "./queries";
import {
  buddyPairs,
  combComments,
  peopleHabits,
  personAskMix,
  personEngagement,
  personModels,
  personTopAgent,
  swarmAskMix,
} from "./queries-extra";
import { runWrappedSql } from "./run-query";
import {
  busiestDay,
  longestStreak,
  monthTotals,
  summarizeHours,
  topSource,
  windowDays,
  wrappedWindow,
} from "./series";
import { loadAgents } from "./swarm";
import { loadUsers, nameOf } from "./users";

/** A name for a user the users list does not have: never the raw id. */
const fallbackName = (userId: string) => `User ${userId.slice(0, 8)}`;

/** People with at least one direct ask in the year, most asks first. Throws when the query fails. */
export async function loadWrappedPeople(
  year: number,
  dialect: DbQueryDialect,
  zone: ViewerZone,
  nowMs: number,
): Promise<WrappedPerson[]> {
  const window = wrappedWindow(year, zone.januaryOffsetMinutes, nowMs);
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
  zone: ViewerZone,
  nowMs: number,
): Promise<PersonWrapped> {
  const window = wrappedWindow(year, zone.januaryOffsetMinutes, nowMs);
  const values = { from: window.from, to: window.to, zone: zoneParam(dialect, zone), user: userId };
  const [
    daily,
    hourly,
    stats,
    mixRows,
    attachments,
    valueRows,
    users,
    swarmMixRows,
    modelRows,
    topAgentRows,
    engagementRows,
    commentRows,
    pairRows,
    agents,
    habitRows,
  ] = await Promise.all([
    runWrappedSql(personDaily, dialect, values),
    runWrappedSql(personHourly, dialect, values),
    runWrappedSql(personStats, dialect, values),
    runWrappedSql(personAskMix, dialect, values),
    runWrappedSql(personAttachments, dialect, values),
    runWrappedSql(personValue, dialect, values),
    loadUsers(),
    runWrappedSql(swarmAskMix, dialect, values),
    runWrappedSql(personModels, dialect, values),
    runWrappedSql(personTopAgent, dialect, values),
    runWrappedSql(personEngagement, dialect, values),
    runWrappedSql(combComments, dialect, values),
    runWrappedSql(buddyPairs, dialect, values),
    loadAgents(),
    runWrappedSql(peopleHabits, dialect, values),
  ]);
  // The ask mix replaces the old per-source query: the same counts, summed by source.
  const sources = mixRows ? sourceTotals(mixRows) : null;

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
  const engagement = engagementRows?.[0] ?? null;
  // A lead hands most asks on, so it tops nearly every list: the favourite is a worker.
  const topAgent = topAgentRows?.find((row) => agents.get(row.agentId)?.isLead !== true);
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

  const listValueUsd = valueRows?.[0] ?? null;
  const persona = pickPersona({
    ...facts,
    windowDays: windowDays(window),
    slackPct: top ? top.slackPct : null,
    mix: personaMix(mixRows, swarmMixRows),
    steering: engagement?.steering ?? null,
    team: teamSignals(habitRows, userId, windowDays(window)),
  });
  const askDates = days.filter((d) => d.tasks > 0).map((d) => d.date);
  const awards = pickPersonAwards(
    {
      directAsks,
      nightPct: facts.nightPct,
      earlyPct: facts.earlyPct,
      weekendPct: facts.weekendPct,
      fanOut,
      agentsReached: facts.agentsReached,
      prLinks: facts.prLinks,
      streakDays: askDates.length > 0 ? longestStreak(askDates) : null,
      steering: engagement?.steering ?? null,
      approvals: engagement?.approvals ?? null,
      biggestDay: facts.biggestDay?.tasks ?? null,
      biggestDate: facts.biggestDay?.date ?? null,
      words: mixRows ? mixRows.reduce((total, row) => total + row.words, 0) : null,
      listValueUsd,
    },
    persona?.id ?? null,
  );

  return {
    window,
    userId,
    name: users.get(userId)?.name ?? fallbackName(userId),
    ...facts,
    asksByMonth: monthTotals(days),
    delivered: attached?.delivered ?? null,
    topSource: top?.source ?? null,
    listValueUsd,
    persona,
    awards,
    extras: withoutAwarded(
      buildExtras({
        userId,
        models: modelRows,
        topAgent: topAgent
          ? {
              agentId: topAgent.agentId,
              name: agents.get(topAgent.agentId)?.name ?? "An agent",
              tasks: topAgent.tasks,
            }
          : null,
        totalTasks: facts.totalTasks,
        pairs: pairRows,
        engagement,
        comments: commentRows,
        mix: mixRows,
        nameOf: nameOf(users),
      }),
      awards,
    ),
  };
}
