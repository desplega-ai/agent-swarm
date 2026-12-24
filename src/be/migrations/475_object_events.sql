-- What happened to an object outside a task: a PR was opened, approved, merged, commented on, ...
--
-- One row per event, with the kinds and refs of `links` (src/links/refs.ts). The verbs live in
-- src/vcs/object-events.ts, not in a CHECK, so a new one needs no table rebuild. Comment text is
-- never stored. db-retention.ts deletes old rows, and after 7 days the rows of objects that
-- nothing links to.
CREATE TABLE object_events (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  verb TEXT NOT NULL,
  -- The name at the provider, not a swarm user.
  actor TEXT,
  -- When it happened at the provider.
  occurredAt TEXT NOT NULL,
  source TEXT NOT NULL,
  -- JSON: title, url, sha.
  data TEXT,
  -- A second delivery of the same event has the same key.
  dedupKey TEXT NOT NULL UNIQUE,
  createdAt TEXT NOT NULL
);

CREATE INDEX idx_object_events_ref ON object_events(kind, ref, occurredAt);
CREATE INDEX idx_object_events_createdAt ON object_events(createdAt);
