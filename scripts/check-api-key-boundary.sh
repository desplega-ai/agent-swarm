#!/bin/bash
# Enforce centralized swarm API-key resolution.
#
# All swarm code must read the API key via getApiKey() / setApiKey() from
# src/utils/api-key.ts. Direct access to `process.env.API_KEY` or
# `process.env.AGENT_SWARM_API_KEY` outside the helper is forbidden so we keep
# a single source of truth for the env precedence
# (AGENT_SWARM_API_KEY > API_KEY) and can later evolve it (e.g. swap to a
# `~/.config/agent-swarm/config.json` lookup) without hunting through 30+
# call sites.
#
# Forbidden patterns (in src/, excluding the helper and tests; this includes
# worker-side runtime code under src/scripts-runtime/):
#   - process.env.API_KEY
#   - process.env.AGENT_SWARM_API_KEY
#   - Static bracket access, optional access, and destructuring of either key
#
# Tests (`src/tests/**`) are exempt — they intentionally mutate the raw env
# to exercise back-compat with the legacy variable name.
#
# Standalone scripts in `scripts/` and integration scripts are NOT scanned;
# they can grow their own conventions without touching production code.

set -euo pipefail

# Keep the existing CI entry point. Parse syntax so bracket access and
# destructuring receive the same check as dot access. Comments are not code.
exec bun "$(dirname "$0")/check-api-key-boundary.ts"
