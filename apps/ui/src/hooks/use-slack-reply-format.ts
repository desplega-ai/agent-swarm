import { useCallback } from "react";
import { useUsers } from "@/api/hooks/use-users";
import { formatSlackReply, type SlackPersonLookup } from "@/lib/slack-text";

/** Finds a person by the Slack identity linked to them in the people directory. */
export function useSlackPerson(): SlackPersonLookup {
  const { data: users } = useUsers();
  return useCallback(
    (slackId: string) =>
      users?.find((user) =>
        user.identities?.some(
          (identity) => identity.kind === "slack" && identity.externalId === slackId,
        ),
      ),
    [users],
  );
}

/**
 * Formats an agent's reply for reading (`formatSlackReply`), with names from
 * the Slack identities linked to people. Display only: the stored text keeps
 * the token, because Slack needs it to ping.
 */
export function useSlackReplyFormat(): (markdown: string) => string {
  const personOf = useSlackPerson();
  return useCallback(
    (markdown: string) => formatSlackReply(markdown, (slackId) => personOf(slackId)?.name),
    [personOf],
  );
}
