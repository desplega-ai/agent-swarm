-- The provider's permanent account id behind a link whose `externalId` is a name that can pass to
-- another account, for example a GitLab username. NULL until the first event from that name.
ALTER TABLE "user_external_ids" ADD COLUMN "accountId" text;
