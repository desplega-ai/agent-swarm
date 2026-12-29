import { AZURE_DEVOPS_BOT_NAME } from "../azure-devops/auth";
import { getBitbucketBotName } from "../bitbucket/auth";
import { BOT_NAMES } from "../github/mentions";
import { getGitLabBotName } from "../gitlab/auth";
import type { VcsProvider } from "./types";

/** The names under which the swarm itself writes at a provider. */
export function swarmNamesAt(provider: VcsProvider): string[] {
  switch (provider) {
    case "forgejo":
      return [];
    case "github":
      return BOT_NAMES;
    case "gitlab":
      return [getGitLabBotName()];
    case "bitbucket":
      return [getBitbucketBotName()];
    case "azure-devops":
      return [AZURE_DEVOPS_BOT_NAME];
  }
}
