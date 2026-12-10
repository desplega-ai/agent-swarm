/**
 * External-event waits: `defer-task wakeOn {event, source, match}` wakes an agent
 * when a provider event arrives. Events enter through the webhook ingest that
 * already emits on `workflowEventBus` (src/http/webhooks.ts); a provider plugs in
 * by implementing this interface and registering in ./index.ts. The scheduler,
 * the tool schema and the table know nothing about any one provider.
 */

/** What a wait targets, normalized by the adapter (e.g. `{repo: "owner/name", number: 7}`). */
export type EventMatch = Record<string, string | number>;

/** A provider event reduced to the shared vocabulary (e.g. `vcs.pr.merged`). */
export type ExternalEvent = { event: string; match: EventMatch };

/** A `confirm` answer; `detail` goes into the wake-up cause (e.g. each required check's conclusion). */
export type ConfirmResult = { happened: boolean; detail?: string };

export interface ExternalEventAdapter {
  /** Provider id as agents write it in `wakeOn.source`, e.g. `github`. */
  readonly source: string;
  /** Shared event names this adapter can serve, e.g. `vcs.pr.merged`. */
  readonly events: readonly string[];
  /** What `match` holds, for the tool description, e.g. `repo (owner/name), number`. */
  readonly matchHint: string;
  /** `workflowEventBus` name prefixes the provider's webhook handler emits under, e.g. `github.pull_request.`. */
  readonly busPrefixes: readonly string[];
  /** True when `confirm` reads with server-held credentials, so task-scoped tokens may not trigger it. */
  readonly readsWithServerCredentials?: boolean;
  /** False when the provider integration is off, so no event could ever arrive. */
  isEnabled(): boolean;
  /** Validate and normalize the agent's match for `event`; throw an Error whose message names the fix. */
  parseMatch(event: string, match: unknown): EventMatch;
  /** Map one bus event to the shared events it signals (usually zero or one). Must not throw. */
  fromBusEvent(busEvent: string, payload: unknown): ExternalEvent[];
  /**
   * Optional authoritative read: has `event` already happened for `match`? Throws
   * when the provider cannot be read. With it, a webhook only names a candidate and
   * the wait fires only on `true`, and boot re-checks pending waits (a delivery
   * missed while the API was down). Without it, the verified webhook is trusted.
   */
  confirm?(event: string, match: EventMatch): Promise<boolean | ConfirmResult>;
}

/** Canonical key for lookup: the same match always yields the same string. */
export function matchKeyOf(match: EventMatch): string {
  return JSON.stringify(Object.entries(match).sort(([a], [b]) => (a < b ? -1 : 1)));
}

export function describeEventWait(source: string, event: string, match: EventMatch): string {
  const target = Object.entries(match)
    .map(([key, value]) => `${key}=${value}`)
    .join(", ");
  return `${event} on ${source} (${target})`;
}

/** Human-facing wait label for UI and Slack deferral lines (single-line, no key=value dump). */
export function formatEventWaitLabel(source: string, event: string, match: EventMatch): string {
  const repo =
    typeof match.repo === "string"
      ? match.repo
          .split("/")
          .map((part) => part.replace(/\s+/g, " ").trim())
          .filter(Boolean)
          .pop()
      : undefined;
  const prNumber =
    typeof match.number === "number" && Number.isInteger(match.number) && match.number > 0
      ? match.number
      : undefined;

  if (repo && prNumber !== undefined) {
    if (event === "vcs.pr.checks_done") return `CI on ${repo} PR #${prNumber}`;
    if (event === "vcs.pr.merged") return `${repo} PR #${prNumber} to merge`;
  }

  const readableEvent = event.replace(/[._]+/g, " ").replace(/\s+/g, " ").trim();
  const readableSource = source.replace(/\s+/g, " ").trim();
  if (readableEvent && readableSource) return `${readableEvent} on ${readableSource}`;
  return readableEvent || readableSource || "external event";
}

export function toConfirmResult(result: boolean | ConfirmResult): ConfirmResult {
  return typeof result === "boolean" ? { happened: result } : result;
}
