-- JSON array of dashboard section IDs. NULL means no list is stored.
ALTER TABLE "roles" ADD COLUMN "sections" text;
