-- The pool image a runtime was started from. The supervisor compares it with the pool's image to
-- replace runtimes that still run the old one. NULL for runtimes started before this migration:
-- the supervisor leaves them alone.
ALTER TABLE "runtime_instances" ADD COLUMN "image" text;
