# @desplega/extensions

This private workspace package defines the rules for extension bundles. The API, dashboard and evaluation runner import individual modules.

## Where to make changes

- Change manifest validation, ownership fields, fork requests and agent profiles in `src/schemas.ts`. The dashboard uses type imports from this module.
- Change package fields and permitted operator edits in `src/operator-fields.ts`. The API authorizes the caller and checks the live owner inside the write transaction.
- Change built-in assignments in `src/builtin-groups.ts`. The composer takes embedded content from the host. The installer applies the deployment flags and renders the selected dialect.
- Change installation history and version activation in `src/store.ts`. The host supplies the current storage instance and catalog lookup. Ownership and adoption progress use the same storage interface.
- Keep existing hash formats stable. `src/canonical.ts` separates the legacy locale order from the code unit order for new bundles. Verify legacy data on both database engines before changing either format.

Keep imports independent of the applications, database drivers and template directories. The API owns hook type checking, authenticated execution and orchestration across asset repositories.

## Local checks

From the repository root, run the following checks after a change.

```sh
bun run --cwd packages/extensions tsc
bun run --cwd packages/extensions test
bun run check:dep-graph
bun run check:builtin-extension-groups
bun run check:extension-schema
bun run check:extension-catalog
```

See [the extension runbook](../../runbooks/extensions.md) for the install, upgrade and recovery procedures.
