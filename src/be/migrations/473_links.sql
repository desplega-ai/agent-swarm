-- Which task made, changed, or works on an object (a PR, an issue, a file, a page, ...).
--
-- One row per edge, for any pair of kinds. The kinds and relations live in src/links/refs.ts,
-- not in a CHECK, so a new one needs no table rebuild. No foreign keys: a ref can name
-- something outside the swarm, and readers skip a ref whose row is gone. Approvals, parent
-- tasks, schedules and workflow runs have their own columns and are not copied here.
CREATE TABLE links (
  id TEXT PRIMARY KEY,
  fromKind TEXT NOT NULL,
  fromRef TEXT NOT NULL,
  relation TEXT NOT NULL,
  toKind TEXT NOT NULL,
  toRef TEXT NOT NULL,
  -- The original URL of a PR or an issue; NULL for objects the swarm stores.
  toUrl TEXT,
  -- What wrote the row, for example 'rule:task-vcs' or 'batch:backfill'.
  writer TEXT NOT NULL,
  createdAt TEXT NOT NULL,
  created_by TEXT,
  updated_by TEXT,
  UNIQUE (fromKind, fromRef, relation, toKind, toRef)
);

CREATE INDEX idx_links_to ON links(toKind, toRef);
