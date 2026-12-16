# Agent Swarm

Describe what changes for the user and why it matters.

Assign each new seeded skill, script, workflow or schedule to one extension in `packages/extensions/src/builtin-groups.ts`.
Run `bun run check:builtin-extension-groups`.

API boot and `bun run seed:scripts` reconcile selected built-in extensions and run storage provisioning independently.
Keep the five `SEED_*` flags compatible. Preserve operator settings and unverifiable legacy content during adoption.
Adopt the `procmem-mine` prototype only with exact source and independently verified v2.17.3 metadata. Preserve all uncertain copies.
Before rollback, freeze writes and stop dispatch. Restore the verified pre-upgrade database and matching configuration with the previous image.
Verify the restored state before enabling old dispatch. An image-only rollback is unsafe on converted databases.
