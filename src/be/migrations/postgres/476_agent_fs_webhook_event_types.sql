-- The event types that the swarm asked agent-fs for, comma-separated, so that a release that
-- wants more updates the hook. NULL for a hook from before this migration: `file.changed` only.
ALTER TABLE "agent_fs_object_webhooks" ADD COLUMN "eventTypes" text;
