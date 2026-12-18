# @desplega/extensions

This private workspace package holds pure extension bundle contracts and helpers: manifest schemas, bundle structural validation, asset specs, skill frontmatter parsing, and content hashing.

The package uses subpath exports instead of a single `"."` entry so a later dashboard import of `schemas` does not pull in `node:crypto`.

## Import boundary

`packages/extensions` is a pure package: no imports from `src/`, `apps/`, other workspace packages (including storage engines), database drivers, or the filesystem.

## Local checks

From the repository root, run these checks after a change:

```sh
bun run --cwd packages/extensions tsc
bun run --cwd packages/extensions test
bun test src/tests/extensions-package-parity.test.ts
bun run check:dep-graph
bun run lint
bun run lint:slop
```
