/**
 * Reads the PRs that tasks work on from their provider, for swarms whose webhooks are missing or
 * send only some events. What it finds goes to `object_events`, with the keys of the webhook
 * path, so an event that both see is stored once.
 *
 * `VCS_LINK_POLL_MINUTES` is read before each run, so a change needs no restart.
 */
import { vcsRefOfUrl } from "../links/refs";
import { scrubSecrets } from "../utils/secret-scrubber";
import type { VcsLinkState } from "../vcs/link-state";
import { checksKey, isoTime, onceKey, type VcsObjectEvent } from "../vcs/object-events";
import { type VcsLinkRef, vcsRefFromUrl } from "../vcs/refs";
import { TASK_TOKEN_VCS_RULE } from "./db/links";
import { readPullState, storeObjectEvents } from "./db/object-events";
import { withLoopPath } from "./event-loop-lag";
import { getStorage } from "./storage";

const DEFAULT_MINUTES = 15;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const LINKED_DAYS = 30;
const COMPLETE_WEBHOOK_DAYS = 7;
const MAX_PULLS_PER_RUN = 50;

/** When this process last read each PR, so that a long list gets its turn over several runs. */
const lastRead = new Map<string, number>();
let timer: ReturnType<typeof setTimeout> | null = null;
let running: Promise<void> | null = null;
let stopped = true;

const repoOf = (ref: string) => ref.slice(0, ref.lastIndexOf("#"));

/** One read of one PR as events. A fact that is already stored has a known key. */
export function pullStateEvents(
  url: string,
  state: VcsLinkState,
  linkedAt: string,
): VcsObjectEvent[] {
  const target = vcsRefOfUrl(url);
  if (!target || state.kind !== "pull" || state.state === "unknown") return [];
  const object = { kind: target.kind, ref: target.ref };
  const now = new Date().toISOString();
  const data = { title: state.title && scrubSecrets(state.title), url: target.url };
  const event = { object, actor: null, data };
  const events: VcsObjectEvent[] = [
    {
      ...event,
      verb: "opened",
      occurredAt: isoTime(state.openedAt ?? linkedAt),
      dedupKey: onceKey(object, "opened"),
    },
  ];
  if (state.state === "merged" || state.state === "closed") {
    const verb = state.state;
    const occurredAt = isoTime(state.closedAt);
    const dedupKey =
      verb === "merged" ? onceKey(object, verb) : checksKey(object, verb, occurredAt);
    events.push({ ...event, verb, occurredAt, dedupKey });
  }
  if (state.headSha && (state.ci === "pass" || state.ci === "fail")) {
    const verb = state.ci === "pass" ? "checks-passed" : "checks-failed";
    events.push({
      ...event,
      verb,
      occurredAt: now,
      data: { ...data, sha: state.headSha },
      dedupKey: checksKey(object, verb, state.headSha),
    });
  }
  return events;
}

type Pull = { ref: string; url: string; linkedAt: string; vcs: VcsLinkRef };

/**
 * The PRs to read now, the longest unread first. A repo whose webhooks send check results sends
 * the rest too, so there only a PR with no event at all is read: it is older than the webhooks.
 */
async function pullsToRead(now: number): Promise<{ pulls: Pull[]; left: number }> {
  const daysAgo = (days: number) => new Date(now - days * DAY_MS).toISOString();
  const { objectEvents } = getStorage().repos;
  const checked = await objectEvents.listWebhookCheckRefs(daysAgo(COMPLETE_WEBHOOK_DAYS));
  const complete = new Set(checked.map(repoOf));
  const pulls: Pull[] = [];
  for (const row of await objectEvents.listOpenLinkedPulls(
    daysAgo(LINKED_DAYS),
    TASK_TOKEN_VCS_RULE,
  )) {
    if (row.hasEvents && complete.has(repoOf(row.ref))) continue;
    const vcs = vcsRefFromUrl(row.url);
    if (vcs?.kind === "pull") pulls.push({ ...row, vcs });
  }
  const known = new Set(pulls.map((pull) => pull.ref));
  for (const ref of lastRead.keys()) if (!known.has(ref)) lastRead.delete(ref);
  pulls.sort((a, b) => (lastRead.get(a.ref) ?? 0) - (lastRead.get(b.ref) ?? 0));
  return {
    pulls: pulls.slice(0, MAX_PULLS_PER_RUN),
    left: Math.max(0, pulls.length - MAX_PULLS_PER_RUN),
  };
}

export async function runVcsLinkPoll(): Promise<void> {
  try {
    const { pulls, left } = await pullsToRead(Date.now());
    if (left > 0) console.log(`[vcs-link-poll] reading ${pulls.length} PRs; ${left} wait`);
    // One at a time: the dashboard shares the lookup slots.
    for (const { ref, url, linkedAt, vcs } of pulls) {
      if (stopped) return;
      const state = await readPullState("link-poll", vcs);
      if (!state) return;
      lastRead.set(ref, Date.now());
      const events = pullStateEvents(url, state, linkedAt);
      if (events.length > 0) await storeObjectEvents(events, "poll");
    }
  } catch (error) {
    console.error(`[vcs-link-poll] failed: ${scrubSecrets(String(error))}`);
  }
}

/** Minutes between two runs; 0 turns the poll off. */
function pollMinutes(): number {
  const raw = process.env.VCS_LINK_POLL_MINUTES?.trim();
  const minutes = raw ? Number(raw) : DEFAULT_MINUTES;
  return Number.isFinite(minutes) && minutes >= 0 ? minutes : DEFAULT_MINUTES;
}

function schedule(firstRun: boolean): void {
  const minutes = pollMinutes();
  // Off: look at the setting again in a minute.
  const delay = minutes === 0 ? MINUTE_MS : Math.max(1_000, minutes * MINUTE_MS);
  timer = setTimeout(
    () => {
      running = withLoopPath("vcs-link-poll", async () => {
        if (pollMinutes() > 0) await runVcsLinkPoll();
      }).finally(() => {
        running = null;
        if (!stopped) schedule(false);
      });
    },
    firstRun ? Math.min(delay, MINUTE_MS) : delay,
  );
  timer.unref();
}

export function startVcsLinkPoll(): void {
  if (!stopped) return;
  stopped = false;
  schedule(true);
}

export async function stopVcsLinkPoll(): Promise<void> {
  stopped = true;
  if (timer) clearTimeout(timer);
  timer = null;
  // At most the read that runs now, which has its own time limit.
  await running;
}
