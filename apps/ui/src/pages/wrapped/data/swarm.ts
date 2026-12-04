// The swarm part of the Wrapped: every chapter from SQL plus the existing REST reports.

import { api } from "@/api/client";
import type { Agent, DbQueryDialect } from "@/api/types";
import { subscriptionSavings } from "@/lib/subscription-savings";
import type {
  CastChapter,
  ClimbChapter,
  RhythmChapter,
  SavingsChapter,
  ShipLogChapter,
  SwarmWrapped,
  WrappedDay,
  WrappedWindow,
} from "../types";
import { pickSwarmAwards } from "./awards";
import { buildMemory, buildModels, buildRecords, buildTogether, commentsRecord } from "./chapters";
import {
  castCost,
  castTasks,
  costByMonth,
  humanFree,
  longestSessions,
  medianTask,
  numOrNull,
  pages,
  prLinks,
  shipAttachments,
  shipTasks,
  taskStats,
  tasksDaily,
  tasksHourly,
  type ViewerZone,
  zoneParam,
} from "./queries";
import {
  buddyPairs,
  buildRecords as buildRecordsQuery,
  combComments,
  dreamingLedger,
  harnessMix,
  memoryFacts,
  memoryRatings,
  modelsByMonth,
  skillRecords,
  swarmTallies,
  taskRecords,
  threadsTogether,
  tokenDays,
} from "./queries-extra";
import { runWrappedSql } from "./run-query";
import {
  busiestDay,
  castAwards,
  growthMultiple,
  longestStreak,
  monthTotals,
  shipItems,
  summarizeHours,
  wrappedWindow,
} from "./series";
import { pickTitle } from "./text";
import { buildHeat, buildTokens, buildWords } from "./tokens";
import { loadUsers, nameOf } from "./users";

/** Below this many tasks in the year, every chapter is null. */
export const MIN_YEAR_TASKS = 20;
/** The cast shows the agents with the most tasks. */
export const CAST_SIZE = 6;
/** `GET /api/savings/summary` rolls up at most 90 days. */
const AUTOMATION_WINDOW_DAYS = 90;
/**
 * The rollup is always the 90 days before now. It belongs to the reviewed year
 * only while that year is the current one or ended this long ago at most.
 */
const AUTOMATION_MAX_AGE_MS = 31 * 24 * 60 * 60 * 1000;

const sum = (values: readonly number[]) => values.reduce((total, n) => total + n, 0);

async function loadSubscriptions(window: WrappedWindow): Promise<SavingsChapter["subscriptions"]> {
  try {
    const [summary, catalog] = await Promise.all([
      api.fetchUsageSummary({ startDate: window.from, endDate: window.to, groupBy: "both" }),
      api.fetchSubscriptionPlans(),
    ]);
    if (!summary.byCredential) return null;
    const s = subscriptionSavings(
      summary.byCredential,
      catalog.plans,
      Date.parse(window.from),
      Date.parse(window.to),
    );
    // Plans that cost more than the work they carried are not a saving.
    if (s.counted.length === 0 || s.saved <= 0) return null;
    return {
      apiValueUsd: s.apiValue,
      plansCostUsd: s.plansCost,
      savedUsd: s.saved,
      multiple: s.plansCost > 0 ? s.apiValue / s.plansCost : null,
      credentials: s.counted.length,
    };
  } catch {
    return null;
  }
}

async function loadAutomation(
  window: WrappedWindow,
  nowMs: number,
): Promise<SavingsChapter["automation"]> {
  if (nowMs - Date.parse(window.to) > AUTOMATION_MAX_AGE_MS) return null;
  try {
    const r = await api.getSavingsSummary({ days: AUTOMATION_WINDOW_DAYS });
    if (!r.valid || !r.total || !(r.total.savingUsd.p50 > 0)) return null;
    return {
      savedUsd: r.total.savingUsd.p50,
      hoursSaved: numOrNull(r.total.hoursSaved?.p50),
      runs: r.total.substitutedRuns,
      windowDays: r.window?.days ?? AUTOMATION_WINDOW_DAYS,
    };
  } catch {
    return null;
  }
}

/** Agents by id. Empty when the list cannot be read. */
export async function loadAgents(): Promise<Map<string, Agent>> {
  try {
    const { agents } = await api.fetchAgents(false);
    return new Map(agents.map((agent) => [agent.id, agent]));
  } catch {
    return new Map();
  }
}

export async function loadSwarmWrapped(
  year: number,
  dialect: DbQueryDialect,
  zone: ViewerZone,
  nowMs: number,
): Promise<SwarmWrapped> {
  const window = wrappedWindow(year, zone.januaryOffsetMinutes, nowMs);
  const values = { from: window.from, to: window.to, zone: zoneParam(dialect, zone) };
  const [
    daily,
    hourly,
    stats,
    median,
    humanFreeRows,
    sessionRows,
    shipTaskRows,
    attachmentRows,
    agentTasks,
    agentCosts,
    prRows,
    pageRows,
    costMonths,
    subscriptions,
    automation,
    agents,
    modelRows,
    harnessRows,
    threadRows,
    pairRows,
    taskRecordRows,
    buildRecordRows,
    skillRecordRows,
    commentRows,
    memoryRows,
    ratingRows,
    dreamRows,
    users,
    tokenDayRows,
    tallyRows,
  ] = await Promise.all([
    runWrappedSql(tasksDaily, dialect, values),
    runWrappedSql(tasksHourly, dialect, values),
    runWrappedSql(taskStats, dialect, values),
    runWrappedSql(medianTask, dialect, values),
    runWrappedSql(humanFree, dialect, values),
    runWrappedSql(longestSessions, dialect, values),
    runWrappedSql(shipTasks, dialect, values),
    runWrappedSql(shipAttachments, dialect, values),
    runWrappedSql(castTasks, dialect, values),
    runWrappedSql(castCost, dialect, values),
    runWrappedSql(prLinks, dialect, values),
    runWrappedSql(pages, dialect, values),
    runWrappedSql(costByMonth, dialect, values),
    loadSubscriptions(window),
    loadAutomation(window, nowMs),
    loadAgents(),
    runWrappedSql(modelsByMonth, dialect, values),
    runWrappedSql(harnessMix, dialect, values),
    runWrappedSql(threadsTogether, dialect, values),
    runWrappedSql(buddyPairs, dialect, values),
    runWrappedSql(taskRecords, dialect, values),
    runWrappedSql(buildRecordsQuery, dialect, values),
    runWrappedSql(skillRecords, dialect, values),
    runWrappedSql(combComments, dialect, values),
    runWrappedSql(memoryFacts, dialect, values),
    runWrappedSql(memoryRatings, dialect, values),
    runWrappedSql(dreamingLedger, dialect, values),
    loadUsers(),
    runWrappedSql(tokenDays, dialect, values),
    runWrappedSql(swarmTallies, dialect, values),
  ]);

  // Both core queries failed: the year could not be read. That is not a quiet swarm.
  if (!daily && !stats) throw new Error("Swarm Wrapped could not read the tasks of this year");
  const totalTasks = daily ? sum(daily.map((d) => d.tasks)) : null;
  if (totalTasks !== null && totalTasks < MIN_YEAR_TASKS) {
    return {
      window,
      climb: null,
      savings: null,
      cast: null,
      shipLog: null,
      rhythm: null,
      models: null,
      together: null,
      memory: null,
      records: null,
      tokens: null,
      words: null,
      heat: null,
      awards: null,
    };
  }
  const summary = stats?.[0] ?? null;

  let climb: ClimbChapter | null = null;
  if (daily && totalTasks) {
    const days: WrappedDay[] = daily.map((d) => ({ date: d.date, tasks: d.tasks }));
    const tasksByMonth = monthTotals(days);
    const completedDates = daily.filter((d) => d.completed > 0).map((d) => d.date);
    climb = {
      totalTasks,
      completedPct: (sum(daily.map((d) => d.completed)) / totalTasks) * 100,
      tasksByMonth,
      growthMultiple: growthMultiple(tasksByMonth),
      busiestDay: busiestDay(days),
      streakDays: completedDates.length > 0 ? longestStreak(completedDates) : null,
      activeDays: days.filter((d) => d.tasks > 0).length,
      agents: agentTasks ? agentTasks.length : null,
      people: summary?.people ?? null,
      medianTaskMinutes: median?.[0] ?? null,
    };
  }

  let tokens: SavingsChapter["tokens"] = null;
  if (costMonths) {
    const total = sum(costMonths.map((m) => m.input + m.output + m.cacheRead + m.cacheWrite));
    const turns = costMonths.map((m) => m.turns).filter((t): t is number => t !== null);
    if (total > 0) {
      tokens = {
        total,
        output: sum(costMonths.map((m) => m.output)),
        cachePct: (sum(costMonths.map((m) => m.cacheRead)) / total) * 100,
        turns: turns.length > 0 ? sum(turns) : null,
      };
    }
  }
  let listValueByMonth: number[] | null = null;
  if (costMonths) {
    listValueByMonth = new Array<number>(12).fill(0);
    for (const m of costMonths) {
      if (m.month >= 1 && m.month <= 12) listValueByMonth[m.month - 1] += m.costUsd;
    }
  }
  // The headline is money saved. With no saving figure, the slide falls to the token line.
  const savings: SavingsChapter | null =
    subscriptions || automation || tokens
      ? { subscriptions, automation, tokens, listValueByMonth }
      : null;

  let cast: CastChapter | null = null;
  if (agentTasks && agentTasks.length > 0) {
    const costs = agentCosts ? new Map(agentCosts.map((c) => [c.agentId, c.costUsd])) : null;
    const allTasks = sum(agentTasks.map((a) => a.tasks));
    // A cost of 0 means no priced session, not a free agent: it stays unknown.
    const top = agentTasks.slice(0, CAST_SIZE).map((row) => {
      const cost = costs?.get(row.agentId);
      return { ...row, costPerTaskUsd: cost && row.tasks > 0 ? cost / row.tasks : null };
    });
    const awards = castAwards(top);
    cast = {
      members: top.map((member, i) => {
        const agent = agents.get(member.agentId);
        return {
          agentId: member.agentId,
          name: agent?.name ?? `Agent ${member.agentId.slice(0, 8)}`,
          harness: agent?.harnessProvider ?? agent?.provider ?? null,
          tasks: member.tasks,
          sharePct: allTasks > 0 ? (member.tasks / allTasks) * 100 : 0,
          costPerTaskUsd: member.costPerTaskUsd,
          award: awards[i],
        };
      }),
      totalAgents: agentTasks.length,
      longestTaskHours: summary?.longestHours ?? null,
      biggestCrew: summary?.biggestCrew ?? null,
    };
  }

  const items = shipItems({
    prLinks: prRows?.[0] ?? null,
    pages: pageRows?.[0]?.count ?? null,
    stats: summary,
    tasks: shipTaskRows?.[0] ?? null,
    attachments: attachmentRows?.[0] ?? null,
  });
  const delivered = attachmentRows?.[0]?.delivered ?? null;
  // Nothing delivered and no kind above zero: no slide, as with a failed source.
  const shipLog: ShipLogChapter | null =
    !delivered && items.length === 0 ? null : { delivered, items };

  let rhythm: RhythmChapter | null = null;
  const hours = hourly ? summarizeHours(hourly) : null;
  if (hours && hours.peakHour !== null) {
    const hf = humanFreeRows?.[0];
    rhythm = {
      tasksByHour: hours.byHour,
      tasksByWeekdayHour: hours.byWeekdayHour,
      peakHour: hours.peakHour,
      busiestWeekday: hours.busiestWeekday,
      humanFreePct: hf && hf.total > 0 ? (hf.humanFree / hf.total) * 100 : null,
      zone: zone.name,
      longestSessions: (sessionRows ?? []).map((row) => ({
        ...pickTitle(row.title, row.memberTitle, row.head),
        source: row.source,
        tasks: row.tasks,
        hours: row.hours,
      })),
    };
  }

  const name = nameOf(users);
  const tallies = tallyRows?.[0] ?? null;
  const chapters = {
    climb,
    savings,
    cast,
    shipLog,
    rhythm,
    models: buildModels(modelRows, harnessRows),
    together: buildTogether(threadRows?.[0] ?? null, pairRows, name),
    memory: buildMemory(memoryRows, ratingRows, dreamRows),
    records: buildRecords([
      ...(taskRecordRows ?? []),
      ...(buildRecordRows ?? []),
      ...(skillRecordRows ?? []),
      commentsRecord(commentRows),
    ]),
    tokens: buildTokens(costMonths, tokenDayRows, tallies),
    words: buildWords(tallies),
    heat: buildHeat(window.year, tokenDayRows, daily),
  };
  return {
    window,
    ...chapters,
    awards: pickSwarmAwards({
      ...chapters,
      steering: tallies?.steering ?? null,
      approvals: tallies?.approvals ?? null,
    }),
  };
}
