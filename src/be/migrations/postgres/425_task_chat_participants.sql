-- Multi-person chat channel threads: the people in the batch when the task was
-- created ({people: [{adapter, externalId, label, starter?, newest?, asked?}],
-- more}). NULL: not a chat task, or created before this column existed.
ALTER TABLE agent_tasks ADD COLUMN "chatParticipants" jsonb;
