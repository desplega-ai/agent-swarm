/**
 * Writes `object_events`, here for PRs and issues, mostly from verified provider webhooks. An event is extra information: an error
 * here is one log line, never an error of the webhook.
 */
import { createHash } from "node:crypto";
import { publishInboxChanged } from "../../inbox/realtime";
import { vcsObjectRef } from "../../links/refs";
import { githubWebLink } from "../../utils/github-host";
import { scrubSecrets } from "../../utils/secret-scrubber";
import {
  admitVcsLinkLookups,
  getVcsLinkStates,
  invalidateVcsLinkState,
  type VcsLinkRef,
  type VcsLinkState,
} from "../../vcs/link-state";
import {
  checkSuiteResult,
  checksKey,
  type VcsObjectEvent,
  vcsObjectEvents,
} from "../../vcs/object-events";
import type { VcsProvider } from "../../vcs/types";
import { getStorage } from "../storage";

const DAY_MS = 24 * 60 * 60_000;

const logFailure = (what: string, error: unknown) =>
  console.error(`[object-events] ${what} failed: ${scrubSecrets(String(error))}`);

type StoredEvent = Omit<VcsObjectEvent, "verb" | "data"> & {
  verb: string;
  data: Record<string, unknown>;
};

export async function storeObjectEvents(
  events: StoredEvent[],
  source: "webhook" | "poll",
): Promise<void> {
  const createdAt = new Date().toISOString();
  const added = await getStorage().repos.objectEvents.insertEvents(
    events.map(({ object, verb, actor, occurredAt, data, dedupKey }) => ({
      id: crypto.randomUUID(),
      kind: object.kind,
      ref: object.ref,
      verb,
      actor,
      occurredAt,
      source,
      data: JSON.stringify(data),
      dedupKey,
      createdAt,
    })),
  );
  if (added > 0) publishInboxChanged();
}

/**
 * Stores what a verified delivery says about a PR or an issue. All of it: a PR opens before any
 * task is linked to it. Check results only for a linked PR, or every pipeline would leave a row.
 */
export async function recordVcsWebhook(
  provider: VcsProvider,
  eventType: string | undefined,
  rawBody: string,
  body: unknown,
): Promise<void> {
  try {
    const bodyHash = createHash("sha256").update(rawBody).digest("hex");
    const events: VcsObjectEvent[] = [];
    for (const event of vcsObjectEvents(provider, eventType, body, bodyHash)) {
      const isCheck = event.verb === "checks-passed" || event.verb === "checks-failed";
      if (!isCheck || (await isLinked(event))) events.push(event);
    }
    if (events.length > 0) await storeObjectEvents(events, "webhook");
  } catch (error) {
    logFailure(`${provider} webhook`, error);
  }
}

const isLinked = ({ object }: Pick<VcsObjectEvent, "object">) =>
  getStorage().repos.links.isLinked(object.kind, object.ref);

const LINKED_PULLS_DAYS = 30;
const LINKED_PULLS_TTL_MS = 60_000;
let linkedPulls: { at: number; any: boolean } | null = null;

/**
 * Whether to read `check_suite` deliveries at all: only when a GitHub PR was linked lately. A busy
 * organization sends thousands, so the answer is kept for a minute.
 */
export async function wantsCheckSuites(): Promise<boolean> {
  if (linkedPulls && Date.now() - linkedPulls.at < LINKED_PULLS_TTL_MS) return linkedPulls.any;
  try {
    const since = new Date(Date.now() - LINKED_PULLS_DAYS * DAY_MS).toISOString();
    const any = await getStorage().repos.links.hasLinksSince("pull-request", "github|", since);
    linkedPulls = { at: Date.now(), any };
    return any;
  } catch (error) {
    logFailure("check for linked PRs", error);
    return false;
  }
}

/** A new read of the PR. Null when `caller` has no lookups left. */
export async function readPullState(
  caller: string,
  pull: VcsLinkRef,
): Promise<VcsLinkState | null> {
  invalidateVcsLinkState(pull.provider, pull.repo, pull.number);
  if (!admitVcsLinkLookups(caller, [pull])) return null;
  const [state] = await getVcsLinkStates([pull]);
  return state ?? null;
}

/**
 * Stores the check result of each linked PR at the suite's commit. One red suite makes the PR red.
 * One green suite says nothing about the others, so the whole CI of the PR is read from GitHub.
 * Do not await it in a webhook: that read can take seconds.
 */
export async function recordCheckSuite(body: unknown): Promise<void> {
  try {
    const suite = checkSuiteResult(body);
    if (!suite) return;
    for (const number of suite.pulls) {
      const pull: VcsLinkRef = { provider: "github", repo: suite.repo, kind: "pull", number };
      const { url, ...object } = vcsObjectRef(pull, githubWebLink(`/${suite.repo}/pull/${number}`));
      if (!(await isLinked({ object }))) continue;
      const verb = suite.failed ? "checks-failed" : "checks-passed";
      const dedupKey = checksKey(object, verb, suite.sha);
      if (await getStorage().repos.objectEvents.hasEvent(dedupKey)) continue;
      let title: string | undefined;
      if (!suite.failed) {
        const state = await readPullState("check-suite", pull);
        if (state?.ci !== "pass") continue;
        title = state.title && scrubSecrets(state.title);
      }
      const data = { title, url, sha: suite.sha };
      await storeObjectEvents(
        [{ object, verb, actor: null, occurredAt: suite.at, data, dedupKey }],
        "webhook",
      );
    }
  } catch (error) {
    logFailure("GitHub check suite", error);
  }
}

const UNLINKED_DAYS = 7;
const SWEEP_WINDOW_DAYS = 14;
const SWEEP_BATCH_ROWS = 500;

/**
 * Deletes the events, 7 days old, of things that nothing in the swarm links to. It looks back two
 * more weeks, so a server that was off for some days still deletes them.
 */
export async function deleteUnlinkedObjectEvents(
  now: Date,
  deadline: number,
  signal: AbortSignal,
): Promise<number> {
  const daysAgo = (days: number) => new Date(now.getTime() - days * DAY_MS).toISOString();
  let deleted = 0;
  while (!signal.aborted && Date.now() < deadline) {
    const count = await getStorage().repos.objectEvents.deleteUnlinkedEvents(
      daysAgo(UNLINKED_DAYS + SWEEP_WINDOW_DAYS),
      daysAgo(UNLINKED_DAYS),
      SWEEP_BATCH_ROWS,
    );
    deleted += count;
    if (count < SWEEP_BATCH_ROWS) break;
    await Bun.sleep(25);
  }
  return deleted;
}
