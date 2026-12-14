-- A citation with `verifies` is a verification: the claim it proves, such as
-- "page /sessions loads 200 on prod at sha abc123". Length is capped at input.
ALTER TABLE task_citations ADD COLUMN verifies TEXT;
