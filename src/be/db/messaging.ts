import type { ChannelMessage } from "../../types";
import { getStorage } from "../storage";

/** Replying between unread pages must not acknowledge the next page. */
export async function acknowledgeOwnPost(agentId: string, posted: ChannelMessage): Promise<void> {
  const storage = getStorage();
  await storage.transaction(async () => {
    const { messaging } = storage.repos;
    const { channelId } = posted;
    const mark = await messaging.findChannelReadState(agentId, channelId);
    const unread = await messaging.countUnreadChannelMessages(
      channelId,
      agentId,
      mark?.lastReadAt ?? null,
    );
    if (unread === 0) await messaging.advanceChannelLastRead(agentId, posted);
  });
}
