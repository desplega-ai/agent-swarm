-- NULL template identifies deferrals written before structured cards.
ALTER TABLE agent_tasks ADD COLUMN "waitingOn" TEXT;
ALTER TABLE agent_tasks ADD COLUMN "statusText" TEXT;
ALTER TABLE agent_tasks ADD COLUMN "deferralTemplate" TEXT;
ALTER TABLE agent_tasks ADD COLUMN "deferralTimezone" TEXT;
ALTER TABLE agent_tasks ADD COLUMN "deferralDefaultTimezone" TEXT;
