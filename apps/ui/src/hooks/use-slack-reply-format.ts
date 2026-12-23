import { useCallback } from "react";
import { useUsers } from "@/api/hooks/use-users";
import { formatSlackReply } from "@/lib/slack-text";

/**
 * Formats an agent's reply for reading (`formatSlackReply`), with names from
 * the Slack identities linked to people. Display only: the stored text keeps
 * the token, because Slack needs it to ping.
 */
export function useSlackReplyFormat(): (markdown: string) => string {
  const { data: users } = useUsers();
  return useCallback(
    (markdown: string) =>
      formatSlackReply(
        markdown,
        (slackId) =>
          users?.find((user) =>
            user.identities?.some(
              (identity) => identity.kind === "slack" && identity.externalId === slackId,
            ),
          )?.name,
      ),
    [users],
  );
}
