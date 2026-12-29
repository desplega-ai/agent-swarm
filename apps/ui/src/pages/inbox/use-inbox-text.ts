/** The text of an item as Sessions shows an answer: checks, small references and readable names. */

import { useMemo } from "react";
import type { InboxItem } from "@/api/types";
import {
  MARKDOWN_IMAGE_COMPONENTS,
  MARKDOWN_IMAGE_REHYPE_PLUGINS,
} from "@/components/shared/markdown-image";
import {
  SwarmLinkChip,
  useSwarmLinkOrigins,
  useSwarmLinkPlugins,
} from "@/components/shared/markdown-link-chip";
import {
  citedSourceComponents,
  rehypeCitedSources,
  rehypeVerifiedChecks,
  verifiedCheckComponents,
} from "@/components/shared/task-citation-sources";
import { useSlackPerson } from "@/hooks/use-slack-reply-format";
import { inboxMarkdown, inboxPlainText } from "@/lib/inbox-text";
import { normalizeNewlines } from "@/lib/utils";

/** The props of `Streamdown` for a `why`. Media shows in place. */
export function useWhyMarkdown(why: string, citations: InboxItem["citations"]) {
  const personOf = useSlackPerson();
  const links = useSwarmLinkPlugins();
  const rehypePlugins = useMemo(
    () => [
      ...MARKDOWN_IMAGE_REHYPE_PLUGINS,
      ...links.slice(-1),
      rehypeVerifiedChecks,
      rehypeCitedSources,
    ],
    [links],
  );
  // New components would close an open tooltip: they change only with the citations.
  const components = useMemo(
    () => ({
      ...MARKDOWN_IMAGE_COMPONENTS,
      "swarm-link": SwarmLinkChip,
      ...verifiedCheckComponents(citations ?? []),
      ...citedSourceComponents(citations ?? []),
    }),
    [citations],
  );
  return {
    children: normalizeNewlines(inboxMarkdown(why, citations ?? [], personOf)),
    components,
    rehypePlugins,
  };
}

/** Makes a text of the inbox readable where it is one plain line. */
export function useInboxPlainText() {
  const personOf = useSlackPerson();
  const origins = useSwarmLinkOrigins();
  return (text: string | null) => (text ? inboxPlainText(text, personOf, origins) : "");
}
