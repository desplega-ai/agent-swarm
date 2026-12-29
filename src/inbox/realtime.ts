/** Tells the open inboxes that something changed. No data goes out: each page reads its list again. */
import { WORKFLOW_RUN_FINISHED_EVENT } from "../be/db/workflow-runs";
import { getStorage } from "../be/storage";
import { realtimeBus } from "../realtime/bus";
import { channelTopic } from "../realtime/channels";
import { workflowEventBus } from "../workflows/event-bus";

export const INBOX_NAMESPACE = "inbox";
export const INBOX_CHANNEL = "changed";
/** At most one event in this time, however much changes. */
const EVENT_DELAY_MS = 1_000;

let pending: ReturnType<typeof setTimeout> | undefined;

/** Call it for what can add an item to somebody's inbox or take one out. */
export function publishInboxChanged(): void {
  getStorage().afterCommit(() => {
    pending ??= setTimeout(() => {
      pending = undefined;
      realtimeBus.publish(channelTopic(INBOX_NAMESPACE, INBOX_CHANNEL), undefined);
    }, EVENT_DELAY_MS);
  });
}

/** Tasks and workflow runs tell it over the bus. All others call `publishInboxChanged`. */
export function startInboxLiveUpdates(): () => void {
  const onTask = (event: string) => {
    // A busy swarm reports a step each second. It changes only a line on the Working shelf.
    if (event !== "task.progress") publishInboxChanged();
  };
  workflowEventBus.onPrefix("task.", onTask);
  workflowEventBus.on(WORKFLOW_RUN_FINISHED_EVENT, publishInboxChanged);
  return () => {
    workflowEventBus.offPrefix("task.", onTask);
    workflowEventBus.off(WORKFLOW_RUN_FINISHED_EVENT, publishInboxChanged);
    clearTimeout(pending);
    pending = undefined;
  };
}
