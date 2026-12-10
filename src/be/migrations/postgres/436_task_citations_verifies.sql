-- A citation with `verifies` is a verification: the claim it proves.
ALTER TABLE "task_citations" ADD COLUMN "verifies" text;
