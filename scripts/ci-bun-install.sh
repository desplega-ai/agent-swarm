#!/bin/bash
# Runs `bun install --frozen-lockfile` in CI and retries when the npm registry fails it.
#
# Why this exists: the runner IPs are shared, and registry.npmjs.org answers bursts of
# tarball requests with 403 (and sometimes 429/5xx). A single failed fetch fails the whole
# install, so a job died in "Install dependencies" before any test ran and the merge queue
# ejected a PR whose own CI was green. A step can retry for about a minute; a lockfile
# install that already fetched some tarballs resumes from the Bun cache.
#
# Usage: bash scripts/ci-bun-install.sh [extra bun install args]
# A job that needs no package of an app leaves it out with --filter '!./apps/<name>'.
# Env: CI_BUN_INSTALL_ATTEMPTS (default 5), CI_BUN_INSTALL_DELAY seconds (default 5, doubles, max 40).
set -euo pipefail

ATTEMPTS="${CI_BUN_INSTALL_ATTEMPTS:-5}"
DELAY="${CI_BUN_INSTALL_DELAY:-5}"

for attempt in $(seq 1 "$ATTEMPTS"); do
  if bun install --frozen-lockfile "$@"; then
    exit 0
  fi
  if [ "$attempt" -lt "$ATTEMPTS" ]; then
    echo "bun install failed (attempt $attempt/$ATTEMPTS), retrying in ${DELAY}s" >&2
    sleep "$DELAY"
    DELAY=$((DELAY * 2 > 40 ? 40 : DELAY * 2))
  fi
done

echo "bun install kept failing after $ATTEMPTS attempts" >&2
exit 1
