#!/bin/bash
set -e

# Root runs this script, and the image PATH starts with directories the worker
# user owns (~/.local/bin, ~/.bun/bin). Resolve commands from system directories
# only while root; the final exec hands the image PATH back to the worker.
WORKER_PATH="$PATH"
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

# ─── Boot model ──────────────────────────────────────────────────────────────
# Harness-credential validation is intentionally NON-FATAL here. The worker
# process runs a TS-level wait loop (`src/commands/credential-wait.ts`) that
# parks the worker after `join-swarm` if creds are missing, polling
# `swarm_config` until they appear. This script does best-effort prep
# (codex login, codex_oauth restore, claude-managed pre-fetch) and emits
# warnings when a provider's expected env vars / files are absent.
#
# The ONLY hard-exit on missing config is `API_KEY` — it's the bootstrap
# requirement for the worker to talk to the API at all, and there's no
# recovery path without it.
#
# See thoughts/taras/plans/2026-05-06-worker-credential-safe-loop.md.
# ────────────────────────────────────────────────────────────────────────────

# BEGIN drop_api_only_env (run by src/tests/entrypoint-api-only-env.test.ts — keep markers stable)
# Only the API server reads these: the reserved encryption key and
# ENV_EXPORT_RESTRICTED_KEYS (src/utils/config-env-export.ts). A deployment that
# shares one Secret or env file with the API (the Helm chart's auth Secret)
# still hands them to this container, so drop them before anything inherits them.
API_ONLY_ENV_KEYS="SECRETS_ENCRYPTION_KEY SECRETS_ENCRYPTION_KEY_FILE \
SLACK_APP_TOKEN SLACK_SIGNING_SECRET GITHUB_APP_PRIVATE_KEY GITHUB_WEBHOOK_SECRET \
FORGEJO_TOKEN FORGEJO_WEBHOOK_SECRET GITLAB_WEBHOOK_SECRET LINEAR_CLIENT_SECRET LINEAR_SIGNING_SECRET JIRA_CLIENT_SECRET \
JIRA_WEBHOOK_TOKEN AZURE_DEVOPS_WEBHOOK_SECRET BITBUCKET_WEBHOOK_SECRET \
AGENTMAIL_WEBHOOK_SECRET API_AGENT_FS_API_KEY TRANSCRIPTION_API_KEY \
ANTIGRAVITY_OAUTH_CLIENT_SECRET"
for api_only_key in $API_ONLY_ENV_KEYS; do
    unset "$api_only_key"
done
unset api_only_key
# END drop_api_only_env

# Validate required environment variables based on provider
HARNESS_PROVIDER="${HARNESS_PROVIDER:-claude}"

# Role defaults to worker, can be set to "lead". Resolved here (rather than
# later in the file) because the API-readiness gate below needs MCP_URL
# before any provider-specific block reads the control-plane API.
ROLE="${AGENT_ROLE:-worker}"
MCP_URL="${MCP_BASE_URL:-http://host.docker.internal:3013}"

if [ -z "$API_KEY" ]; then
    echo "Error: API_KEY environment variable is required"
    exit 1
fi

# ─── API readiness gate ──────────────────────────────────────────────────────
# The control-plane API must be reachable before ANY provider-specific setup
# reads it — the claude-managed / codex OAuth restore blocks immediately
# below both fetch swarm_config over HTTP. A worker that can't reach the API
# can't poll tasks either, so a half-provisioned worker that limps into
# credential-wait with no config is worse than a container that exits
# cleanly. Bounded so a dead API never blocks boot forever. Timeout is
# operator-tunable via WORKER_API_READY_TIMEOUT_SECONDS — see
# apps/ui/src/lib/configuration-catalog.ts.
# BEGIN wait_for_api_ready (shell shim exercised by src/tests/entrypoint-api-readiness.test.ts)
wait_for_api_ready() {
    /usr/local/bin/bun --no-orphans /usr/local/lib/agent-swarm/entrypoint-api-readiness.ts \
        "$1" "${WORKER_API_READY_TIMEOUT_SECONDS:-90}"
}
# END wait_for_api_ready

wait_for_api_ready "$MCP_URL"

# ─── Worker token exchange (WORKER_TOKEN_EXCHANGE, off by default) ───────────
# Trades the shared swarm key for this agent's own worker token before any step
# reads config, writes a file, or runs setup code. A failure stops the boot: a
# worker never continues on the shared key while the switch is on.
# BEGIN exchange_worker_token (run by src/tests/entrypoint-worker-token.test.ts)
exchange_worker_token() {
    local token="" shared_keys=() drop=() key entry name value

    # An older boot may have left the shared key in this file on a volume. The
    # MCP config step below writes it again, except for claude-managed.
    rm -f /workspace/.mcp.json || echo "[entrypoint] WARNING: could not remove the old /workspace/.mcp.json"

    # A session token (set by hand, or by a runtime pool) needs no exchange.
    for key in "$API_KEY" "${AGENT_SWARM_API_KEY:-}"; do
        case "$key" in
            "") ;;
            aseph_*) token="${token:-$key}" ;;
            *) shared_keys+=("$key") ;;
        esac
    done
    [ "${#shared_keys[@]}" -gt 0 ] || return 0

    if [ -z "$token" ]; then
        # The key goes over stdin and the token comes back on stdout, so
        # neither shows up in `ps` or in the logs.
        token="$(printf '%s' "${AGENT_SWARM_API_KEY:-$API_KEY}" | /usr/local/bin/bun --no-orphans \
            /usr/local/lib/agent-swarm/entrypoint-worker-token.ts "$MCP_URL")" || exit 1
    fi

    while IFS= read -r -d '' entry; do
        name="${entry%%=*}"
        value="${entry#*=}"
        [ "$name" != "API_KEY" ] || continue
        for key in "${shared_keys[@]}"; do
            if [ "$value" = "$key" ]; then
                drop+=(-u "$name")
            elif [[ "$value" == *"$key"* ]]; then
                echo "[entrypoint] WARNING: $name contains the shared swarm key. Remove it from this container."
            fi
        done
    done < <(env -0)

    # Start this script again: /proc/<pid>/environ keeps the environment a
    # process started with, so an unset alone leaves the shared key readable
    # there. The second run finds only the token and continues.
    export API_KEY="$token"
    exec env "${drop[@]}" PATH="$WORKER_PATH" "$0" "$@"
}

case "$(printf '%s' "${WORKER_TOKEN_EXCHANGE:-}" | tr '[:upper:]' '[:lower:]')" in
    true|1) exchange_worker_token "$@" ;;
    ""|false|0) ;;
    *)
        echo "[entrypoint] FATAL: WORKER_TOKEN_EXCHANGE must be true or false."
        exit 1
        ;;
esac
# END exchange_worker_token

if [ "$HARNESS_PROVIDER" = "pi" ]; then
    # Pi-mono auth: ANTHROPIC_API_KEY, OPENROUTER_API_KEY, NAN_API_KEY (or its
    # HELMCODE_API_NAN alias), HELMCODE_API_KEY, or auth.json must exist — UNLESS MODEL_OVERRIDE selects amazon-bedrock, in which case
    # credential resolution is delegated to the AWS SDK at first inference
    # call (env vars, ~/.aws/*, SSO, IMDS, assume-role, etc.). The boot gate
    # in checkPiMonoCredentials short-circuits to satisfiedBy=sdk-delegated
    # for that case, so don't emit a misleading warning here.
    case "$(echo "${MODEL_OVERRIDE:-}" | tr '[:upper:]' '[:lower:]')" in
        amazon-bedrock/*)
            echo "pi provider: MODEL_OVERRIDE=${MODEL_OVERRIDE} — AWS SDK will resolve Bedrock credentials at runtime (env, ~/.aws/*, SSO, IMDS)."
            ;;
        *)
            if [ -z "$ANTHROPIC_API_KEY" ] && [ -z "$OPENROUTER_API_KEY" ] && [ -z "${NAN_API_KEY:-}" ] && [ -z "${HELMCODE_API_NAN:-}" ] && [ -z "${HELMCODE_API_KEY:-}" ] && [ -z "${ZAI_API_KEY:-}" ] && [ ! -f "$HOME/.pi/agent/auth.json" ]; then
                echo "Warning: pi provider has no credentials yet (ANTHROPIC_API_KEY / OPENROUTER_API_KEY / NAN_API_KEY / HELMCODE_API_NAN / HELMCODE_API_KEY / ZAI_API_KEY / ~/.pi/agent/auth.json). Worker will park in credential-wait until creds appear in swarm_config."
            fi
            ;;
    esac
elif [ "$HARNESS_PROVIDER" = "dsh" ]; then
    if [ -z "$DEEPSEEK_API_KEY" ] && [ -z "$OPENROUTER_API_KEY" ]; then
        echo "Warning: dsh provider has no credentials yet (DEEPSEEK_API_KEY / OPENROUTER_API_KEY). Worker will park in credential-wait until creds appear in swarm_config."
    fi
elif [ "$HARNESS_PROVIDER" = "amp" ]; then
    if [ -z "$AMP_API_KEY" ]; then
        echo "Warning: amp provider has no credentials yet (AMP_API_KEY). Worker will park in credential-wait until creds appear in swarm_config."
    fi
elif [ "$HARNESS_PROVIDER" = "grok" ]; then
    if [ -z "${GROK_BUILD_API_KEY:-}" ] && [ -z "$XAI_API_KEY" ] && [ -z "$OPENROUTER_API_KEY" ]; then
        echo "Warning: grok provider has no credentials yet (GROK_BUILD_API_KEY, XAI_API_KEY or OPENROUTER_API_KEY). Worker will park in credential-wait until creds appear in swarm_config."
    fi
elif [ "$HARNESS_PROVIDER" = "vibe" ]; then
    if [ -z "${MISTRAL_API_KEY:-}" ]; then
        echo "Warning: vibe provider has no credentials yet (MISTRAL_API_KEY). Worker will park in credential-wait until creds appear in swarm_config."
    fi
elif [ "$HARNESS_PROVIDER" = "fx" ]; then
    # fx reaches models through OpenRouter (openrouter/<vendor>/<id>), OpenAI
    # (a bare id) or Vercel AI Gateway (vercel/<vendor>/<id>). It cannot use
    # ANTHROPIC_API_KEY: fx has no Anthropic Messages protocol.
    if [ -z "$OPENROUTER_API_KEY" ] && [ -z "$OPENAI_API_KEY" ] && [ -z "${AI_GATEWAY_API_KEY:-}" ]; then
        echo "Warning: fx provider has no credentials yet (OPENROUTER_API_KEY / OPENAI_API_KEY / AI_GATEWAY_API_KEY). Worker will park in credential-wait until creds appear in swarm_config."
    fi
elif [ "$HARNESS_PROVIDER" = "cursor" ]; then
    if [ -z "$CURSOR_API_KEY" ]; then
        echo "Warning: cursor provider has no credentials yet (CURSOR_API_KEY). Worker will park in credential-wait until creds appear in swarm_config."
    fi
elif [ "$HARNESS_PROVIDER" = "opencode" ]; then
    # opencode auth: OPENROUTER_API_KEY, ANTHROPIC_API_KEY, OPENAI_API_KEY,
    # NAN_API_KEY (or its HELMCODE_API_NAN alias), HELMCODE_API_KEY,
    # ZAI_API_KEY, or auth.json must exist
    OPENCODE_AUTH_FILE="${HOME}/.local/share/opencode/auth.json"
    if [ -z "$OPENROUTER_API_KEY" ] && [ -z "$ANTHROPIC_API_KEY" ] && [ -z "$OPENAI_API_KEY" ] && [ -z "${NAN_API_KEY:-}" ] && [ -z "${HELMCODE_API_NAN:-}" ] && [ -z "${HELMCODE_API_KEY:-}" ] && [ -z "${ZAI_API_KEY:-}" ] && [ ! -f "$OPENCODE_AUTH_FILE" ]; then
        echo "Warning: opencode provider has no credentials yet (OPENROUTER_API_KEY / ANTHROPIC_API_KEY / OPENAI_API_KEY / NAN_API_KEY / HELMCODE_API_NAN / HELMCODE_API_KEY / ZAI_API_KEY / ${OPENCODE_AUTH_FILE}). Worker will park in credential-wait until creds appear in swarm_config."
    fi
elif [ "$HARNESS_PROVIDER" = "claude-managed" ]; then
    # Claude Managed Agents — sessions run in Anthropic's cloud sandbox.
    # No CLI binary needed; the worker process is a thin SSE relay.
    #
    # Required env vars (all four):
    #   ANTHROPIC_API_KEY       — credential for the SDK
    #   MANAGED_AGENT_ID        — pre-created agent (claude-managed-setup)
    #   MANAGED_ENVIRONMENT_ID  — pre-created environment (claude-managed-setup)
    #   MCP_BASE_URL            — public HTTPS URL where Anthropic can reach /mcp
    #
    # Restoration order: respect externally-set env vars first; only fall back
    # to swarm_config when missing. Mirrors the codex_oauth restoration block
    # above (L13-71) — same fetch endpoint, different keys.
    if [ -n "$API_KEY" ] && [ -n "$MCP_BASE_URL" ]; then
        for KEY_TUPLE in "ANTHROPIC_API_KEY:anthropic_api_key" \
                         "MANAGED_AGENT_ID:managed_agent_id" \
                         "MANAGED_ENVIRONMENT_ID:managed_environment_id" \
                         "MANAGED_MCP_VAULT_ID:managed_mcp_vault_id"; do
            ENV_VAR="${KEY_TUPLE%%:*}"
            CONFIG_KEY="${KEY_TUPLE##*:}"
            # Only fill if the env var isn't already set externally.
            if [ -z "$(eval "echo \$$ENV_VAR")" ]; then
                VALUE=$(curl -sf -H "Authorization: Bearer ${API_KEY}" \
                    "${MCP_BASE_URL}/api/config/resolved?includeSecrets=true&key=${CONFIG_KEY}" \
                    2>/dev/null | jq -r ".configs[] | select(.key == \"${CONFIG_KEY}\") | .value // empty" 2>/dev/null | head -1)
                if [ -n "$VALUE" ]; then
                    export "$ENV_VAR=$VALUE"
                    echo "[entrypoint] Restored claude-managed config from swarm_config: $ENV_VAR"
                fi
            fi
        done
    fi

    # Soft-validate the four required env vars (TS-level loop will block until ready).
    MISSING=""
    [ -z "$ANTHROPIC_API_KEY" ] && MISSING="$MISSING ANTHROPIC_API_KEY"
    [ -z "$MANAGED_AGENT_ID" ] && MISSING="$MISSING MANAGED_AGENT_ID"
    [ -z "$MANAGED_ENVIRONMENT_ID" ] && MISSING="$MISSING MANAGED_ENVIRONMENT_ID"
    [ -z "$MCP_BASE_URL" ] && MISSING="$MISSING MCP_BASE_URL"
    if [ -n "$MISSING" ]; then
        echo "Warning: claude-managed provider missing:$MISSING"
        echo "  Run \`bun run src/cli.tsx claude-managed-setup\` from your laptop to create"
        echo "  the Anthropic-side agent + environment and persist their IDs to swarm_config."
        echo "  MCP_BASE_URL must be a public HTTPS URL (ngrok / Cloudflare Tunnel in dev)."
        echo "  Worker will park in credential-wait until they appear."
    fi
elif [ "$HARNESS_PROVIDER" = "devin" ]; then
    # Devin auth: DEVIN_API_KEY and DEVIN_ORG_ID must exist (soft check; TS loop blocks).
    if [ -z "$DEVIN_API_KEY" ] || [ -z "$DEVIN_ORG_ID" ]; then
        echo "Warning: devin provider missing DEVIN_API_KEY / DEVIN_ORG_ID. Worker will park in credential-wait until they appear in swarm_config."
    else
        echo "Devin API: configured (org: ${DEVIN_ORG_ID})"
    fi
elif [ "$HARNESS_PROVIDER" = "codex" ]; then
    WORKER_CODEX_HOME="/home/worker/.codex"

    # If a stale api-key-mode auth.json is on disk, drop it so the OAuth path
    # below can write fresh chatgpt-mode credentials. (codex_oauth wins over
    # OPENAI_API_KEY — the prior boot may have written an api-key auth.json
    # before this precedence flip.) Keep an existing chatgpt-mode auth.json
    # in place; the runtime adapter handles refresh-on-stale.
    if [ -f "$WORKER_CODEX_HOME/auth.json" ]; then
        EXISTING_AUTH_MODE=$(jq -r '.auth_mode // empty' "$WORKER_CODEX_HOME/auth.json" 2>/dev/null || echo "")
        if [ "$EXISTING_AUTH_MODE" != "chatgpt" ]; then
            rm -f "$WORKER_CODEX_HOME/auth.json"
        fi
    fi

    # Auth path 1: Seed slot 0 from swarm config store at boot (backwards-compat),
    # falling back to a plain CODEX_OAUTH container env var when the config
    # store has nothing. Tries codex_oauth_0 first (post-migration 071), then
    # legacy codex_oauth key, then $CODEX_OAUTH. Runner handles per-task
    # materialization for multi-slot pools; this is only a boot-time seed so
    # the credential-wait loop sees auth.json on fresh containers.
    #
    # `checkCodexCredentials` (codex-adapter.ts) treats a bare CODEX_OAUTH env
    # var as `satisfiedBy: 'side-effect-pending'` — i.e. it trusts THIS block
    # to materialise ~/.codex/auth.json from it. Previously nothing did: this
    # block only ever queried the config store, so a container-only
    # CODEX_OAUTH was never written to disk and every task auth-errored
    # (issue #1102 bug 1, repro 2). Resolving into a *different* local
    # variable (not reusing the `CODEX_OAUTH` name) also fixes a second,
    # compounding bug: the old code did `CODEX_OAUTH=$(curl ... )`, which
    # clobbered the container-provided $CODEX_OAUTH with an empty string
    # whenever the config store had no row — destroying the very env var the
    # boot gate said was present, which is why the boot loop kept reporting
    # it "missing" despite it genuinely being set and valid.
    #
    # The refresh token is deliberately blanked below (matching the
    # runner/adapter pool auth.json — see credentialsToAuthJson in
    # auth-json.ts): this boot-seeded file is the last place a live pool
    # refresh token could otherwise land on worker disk, and any Codex CLI
    # run against it before the runner's first per-task overwrite
    # (credential-wait probes, manual runs, crash loops) would self-refresh
    # outside the /api/oauth/refresh-locks lock — an unlocked rotation that
    # can revoke the whole token family. A container-provided CODEX_OAUTH is
    # single-slot/non-pool, so this is a one-time seed same as the
    # config-store path — the runner never refreshes it back to a
    # `codex_oauth_<n>` config-store slot.
    # Gate on MCP_URL (already defaulted at L26), not the raw MCP_BASE_URL —
    # a standalone container that relies on the default API URL would
    # otherwise never reach the CODEX_OAUTH env-var fallback below, even
    # though every other API call in this script (wait_for_api_ready,
    # /api/repos, etc.) already treats MCP_URL as "the" base
    # URL. checkCodexCredentials (codex-adapter.ts) marks a bare CODEX_OAUTH
    # as satisfiedBy: 'side-effect-pending' the moment it's set, trusting
    # this block to write auth.json — so gating on the unset raw var meant
    # the boot gate reported ready while no auth.json ever materialized and
    # every task auth-errored.
    if [ ! -f "$WORKER_CODEX_HOME/auth.json" ] && [ -n "$API_KEY" ] && [ -n "$MCP_URL" ]; then
        CODEX_OAUTH_SEED=$(curl -sf -H "Authorization: Bearer ${API_KEY}" \
            "${MCP_URL}/api/config/resolved?includeSecrets=true" \
            2>/dev/null | jq -r '
              (.configs[] | select(.key == "codex_oauth_0") | .value // empty),
              (.configs[] | select(.key == "codex_oauth") | .value // empty)
            ' 2>/dev/null | head -1)
        CODEX_OAUTH_SEED_STANDALONE=false
        if [ -z "$CODEX_OAUTH_SEED" ] && [ -n "${CODEX_OAUTH:-}" ]; then
            CODEX_OAUTH_SEED="$CODEX_OAUTH"
            CODEX_OAUTH_SEED_STANDALONE=true
            echo "[entrypoint] No codex_oauth_0/codex_oauth in config store; seeding from CODEX_OAUTH env var"
        fi
        if [ -n "$CODEX_OAUTH_SEED" ]; then
            if ! echo "$CODEX_OAUTH_SEED" | jq '.' >/dev/null 2>&1; then
                echo "Warning: codex_oauth source is not valid JSON, skipping" >&2
            else
                mkdir -p "$WORKER_CODEX_HOME"
                # Refresh token handling depends on the source: config-store
                # pool credentials get their refresh_token blanked (see the
                # comment above this block — an unlocked self-refresh outside
                # /api/oauth/refresh-locks can revoke the whole token family
                # for a *pool* credential the runner rotates). A standalone
                # container-provided CODEX_OAUTH is single-slot/non-pool and
                # never gets a per-task overwrite from the runner, so
                # blanking its refresh token here would permanently strip the
                # only copy — leaving the Codex CLI unable to renew an
                # expired access token for the lifetime of the container.
                # Preserve it on the standalone path. Read via jq's `env`
                # builtin (rather than --argjson) so the invocation below
                # keeps its plain, unadorned shape — extractCodexOauthSeedFilter
                # in src/tests/entrypoint-codex-oauth-seed.test.ts locates this
                # program by anchoring on that exact prefix and re-runs it
                # against real jq.
                export CODEX_OAUTH_SEED_STANDALONE
                if ! echo "$CODEX_OAUTH_SEED" | jq '
                    (env.CODEX_OAUTH_SEED_STANDALONE == "true") as $standalone |
                    if .auth_mode == "chatgpt" then
                      (if $standalone then . else .tokens.refresh_token = "" end)
                    elif (.access and .refresh and .accountId and .expires) then
                      {
                        auth_mode: "chatgpt",
                        OPENAI_API_KEY: null,
                        tokens: {
                          id_token: .access,
                          access_token: .access,
                          refresh_token: (if $standalone then (.refresh // "") else "" end),
                          account_id: .accountId
                        },
                        last_refresh: (now | floor | todateiso8601),
                        expires: .expires
                      }
                    else
                      error("codex_oauth value is neither auth.json format nor flat credential format")
                    end
                ' > "$WORKER_CODEX_HOME/auth.json"; then
                    echo "Warning: codex_oauth source could not be converted to auth.json, skipping" >&2
                    rm -f "$WORKER_CODEX_HOME/auth.json"
                else
                chown worker:worker "$WORKER_CODEX_HOME/auth.json" 2>/dev/null || true
                chmod 600 "$WORKER_CODEX_HOME/auth.json"
                echo "[entrypoint] Seeded codex OAuth credentials (slot 0)"
                fi
            fi
        fi
    fi

    # Auth path 2: Fallback — bootstrap an api-key auth.json from OPENAI_API_KEY
    # when no codex_oauth is configured (or the restore above failed).
    if [ -n "${OPENAI_API_KEY:-}" ] && [ ! -f "$WORKER_CODEX_HOME/auth.json" ]; then
        mkdir -p "$WORKER_CODEX_HOME"
        chown -R worker:worker "$WORKER_CODEX_HOME" 2>/dev/null || true
        if gosu worker bash -c 'printenv OPENAI_API_KEY | codex login --with-api-key' >/dev/null 2>&1; then
            echo "Codex: registered OPENAI_API_KEY via 'codex login --with-api-key'"
        else
            echo "Warning: 'codex login --with-api-key' failed; worker may fail at first turn" >&2
        fi
    fi

    # Soft-check; TS-level loop will block until auth.json materialises.
    if [ ! -f "$WORKER_CODEX_HOME/auth.json" ]; then
        echo "Warning: codex provider has no auth.json yet (no OPENAI_API_KEY, no codex_oauth in config store, no pre-existing ~/.codex/auth.json). Worker will park in credential-wait until creds appear in swarm_config."
    fi
elif [ "$HARNESS_PROVIDER" = "antigravity" ]; then
    # Managed Antigravity OAuth slots (antigravity_oauth_*) stay in the config store
    # and are materialized into an isolated per-session HOME by AntigravityAdapter
    # so account removal in Connect takes effect immediately on the next task.
    WORKER_AGY_TOKEN="/home/worker/.gemini/antigravity-cli/antigravity-oauth-token"
    HAS_AGY_CONFIG_SLOT=""
    if [ -n "$API_KEY" ] && [ -n "$MCP_URL" ]; then
        HAS_AGY_CONFIG_SLOT=$(curl -sf -H "Authorization: Bearer ${API_KEY}" \
            "${MCP_URL}/api/config/resolved?includeSecrets=true" \
            2>/dev/null | jq -r '
              [.configs[] | select((.key == "antigravity_oauth" or (.key | test("^antigravity_oauth_[0-9]+$"))) and ((.value // "") | length > 0))] | if length > 0 then "yes" else empty end
            ' 2>/dev/null || true)
    fi
    if [ -z "$HAS_AGY_CONFIG_SLOT" ] && [ ! -f "$WORKER_AGY_TOKEN" ] && [ -z "${ANTIGRAVITY_OAUTH:-}" ] && [ -z "${GEMINI_API_KEY:-}" ] && [ -z "${AGY_ADC_AUTH:-}" ]; then
        echo "Warning: antigravity provider has no credentials yet (antigravity_oauth, GEMINI_API_KEY, or AGY_ADC_AUTH). Worker will park in credential-wait until creds appear in swarm_config."
    fi
else
    # Claude auth (default) — soft check; TS-level loop blocks if missing.
    # Gateway (ANTHROPIC_AUTH_TOKEN) and cloud (CLAUDE_CODE_USE_*) routes count too.
    if [ -z "$CLAUDE_CODE_OAUTH_TOKEN" ] && [ -z "$ANTHROPIC_API_KEY" ] && [ -z "$ANTHROPIC_AUTH_TOKEN" ] \
        && [ -z "$CLAUDE_CODE_USE_FOUNDRY" ] && [ -z "$CLAUDE_CODE_USE_BEDROCK" ] && [ -z "$CLAUDE_CODE_USE_VERTEX" ]; then
        echo "Warning: claude provider has no credentials yet (CLAUDE_CODE_OAUTH_TOKEN / ANTHROPIC_API_KEY / a gateway or cloud route). Worker will park in credential-wait until creds appear in swarm_config."
    fi
fi

# ---- Git safe.directory backstop ----
# Avoid "dubious ownership" when /workspace dirs are owned by a different uid
# (root-owned auto-clone, host-mounted volumes, etc.).
# --system writes to /etc/gitconfig and applies to ALL users, so the worker
# user inherits this after the gosu drop below.
git config --system --add safe.directory '*' 2>/dev/null || true

# ---- prek pre-push for every clone ----
# install-repo-hooks.sh only reaches a repo's registered clonePath. A fresh clone
# elsewhere (mktemp dirs in workflow briefs, second checkouts) had no pre-push hook.
# A system init.templateDir makes git copy a pre-push shim into every new clone;
# the shim runs prek only for repos the auto-clone loop below lists in
# agent-swarm.prekHookRepo (registered with hooks enabled). Skipped when prek is absent.
PREK_TEMPLATE_SHIM=/usr/local/lib/agent-swarm/prek-template-pre-push
if command -v prek >/dev/null 2>&1 && [ -f "$PREK_TEMPLATE_SHIM" ]; then
    GIT_TEMPLATE_DIR_SWARM=/usr/local/share/agent-swarm/git-template
    rm -rf "$GIT_TEMPLATE_DIR_SWARM"
    mkdir -p "$GIT_TEMPLATE_DIR_SWARM/hooks"
    # Keep git's stock template (info/exclude, description) next to the shim.
    [ -d /usr/share/git-core/templates ] && cp -R /usr/share/git-core/templates/. "$GIT_TEMPLATE_DIR_SWARM/" 2>/dev/null
    rm -f "$GIT_TEMPLATE_DIR_SWARM"/hooks/*.sample
    install -m 755 "$PREK_TEMPLATE_SHIM" "$GIT_TEMPLATE_DIR_SWARM/hooks/pre-push" \
        && git config --system init.templateDir "$GIT_TEMPLATE_DIR_SWARM" \
        || echo "Warning: could not set up the prek git template"
fi
git config --system --unset-all agent-swarm.prekHookRepo 2>/dev/null || true

# Create personal workspace subdirectories.
# NOTE: Shared disk subdirectories are created per-agent below (see
# "Setting up per-agent directories" block), NOT here.
mkdir -p /workspace/personal/memory 2>/dev/null || true
# BEGIN chown_no_follow
# A persistent workspace keeps worker-written files across boots, so a worker can
# leave a symlink where root chowns next boot. Chown only a path with no symlink
# in it, and never dereference.
chown_no_follow() {
    local path="$1"
    if [ "$(realpath -m -- "$path" 2>/dev/null)" != "$path" ]; then
        echo "  Warning: not chowning ${path}: it resolves through a symlink"
        return 0
    fi
    chown -h worker:worker "$path" 2>/dev/null || true
}
# END chown_no_follow
# chown individual dirs (not -R) to avoid EPERM on mount-managed system files
chown_no_follow /workspace/personal
chown_no_follow /workspace/personal/memory
# A reused named volume keeps the owner from its first mount, which may be root.
chown worker:worker /logs 2>/dev/null || true

# ROLE and MCP_URL are resolved earlier (see the API readiness gate above),
# before any provider-specific block can read the control-plane API.

# Get version from compiled binary (extract just the version number)
VERSION=$(/usr/local/bin/agent-swarm version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' || echo "unknown")

echo "=== Agent Swarm ${ROLE^} v${VERSION} ==="
echo "Agent ID: ${AGENT_ID:-<not set>}"
echo "Harness Provider: $HARNESS_PROVIDER"
echo "MCP Base URL: $MCP_URL"
echo "Session ID: ${SESSION_ID:-<auto-generated>}"
echo "Working Directory: /workspace"
echo "[entrypoint] Claude Code auto-updater disabled: DISABLE_AUTOUPDATER=${DISABLE_AUTOUPDATER:-<unset>} (version: $(claude --version 2>/dev/null || echo unavailable))"
echo "=========================="

# ---- Fetch swarm config from API ----
# BEGIN swarm_config_env (extracted verbatim by src/tests/entrypoint-export-to-env.test.ts — keep markers stable)
# KEY='value' lines for every config row the worker env may carry. Skipped:
#   - codex_oauth and codex_oauth_<n>: provider auth blobs with live refresh
#     tokens, read on demand. Exporting them puts a replayable refresh token in
#     every process env, and a replay revokes the whole token family. Mirrors
#     isCodexOAuthConfigKey in src/providers/codex-oauth/env-keys.ts.
#   - HARNESS_PROVIDER / CLAUDE_TRANSPORT: read by the runner from
#     /api/config/resolved on each iteration; a boot copy would go stale.
#   - keys that are not POSIX shell identifiers (e.g. CF-Access-Client-Id):
#     sourcing one runs it as a command. The runner still resolves them per
#     request via headerConfigKeys.
#   - rows with exportToEnv=false: they stay server-side (connections, script
#     credential bindings). An API without the field exports everything.
swarm_config_env_lines() {
    jq -r '.configs[] | select((.key | test("^(codex|antigravity)_oauth(_[0-9]+)?$") | not) and .key != "HARNESS_PROVIDER" and .key != "CLAUDE_TRANSPORT") | select(.key | test("^[A-Za-z_][A-Za-z0-9_]*$")) | select(.exportToEnv != false) | "\(.key)=" + (.value | @sh)' "$1"
}

# Names of exportToEnv=false rows, so a copy in the container env is dropped too.
swarm_config_withheld_keys() {
    jq -r '.configs[] | select(.exportToEnv == false) | .key | select(test("^[A-Za-z_][A-Za-z0-9_]*$"))' "$1"
}

# Keys the runner resolves per task and, with no row, falls back to the
# deployment value for (fetchAgentFsDrive). Run before sourcing the rows: it
# keeps each deployment value (docker -e, compose) as SWARM_DEPLOYMENT_<KEY>,
# so a deleted row falls back to it, never to this boot copy of the row.
# SWARM_DEPLOYMENT_KEYS names the keys saved, set or not. An exportToEnv=false
# row drops its copy below; the runner moves the rest out of its env at start.
swarm_save_deployment_env() {
    export SWARM_DEPLOYMENT_KEYS="AGENT_FS_DEFAULT_ORG_ID AGENT_FS_DEFAULT_DRIVE_ID"
    for deployment_key in $SWARM_DEPLOYMENT_KEYS; do
        eval "[ -z \"\${$deployment_key+x}\" ] || export SWARM_DEPLOYMENT_$deployment_key=\"\${$deployment_key}\""
    done
    unset deployment_key
}
# END swarm_config_env

if [ -n "$AGENT_ID" ]; then
    swarm_save_deployment_env
    echo "Fetching swarm config from API..."
    if curl -s -f -H "Authorization: Bearer ${API_KEY}" \
       -H "X-Agent-ID: ${AGENT_ID}" \
       "${MCP_URL}/api/config/resolved?agentId=${AGENT_ID}&includeSecrets=true" \
       > /tmp/swarm_config.json 2>/dev/null; then

        CONFIG_COUNT=$(jq '.configs | length' /tmp/swarm_config.json 2>/dev/null || echo "0")
        if [ "$CONFIG_COUNT" -gt 0 ]; then
            echo "Found $CONFIG_COUNT config entries, exporting as env vars..."
            SKIPPED_NONIDENT=$(jq -r '.configs[] | select((.key | test("^(codex|antigravity)_oauth(_[0-9]+)?$") | not) and .key != "HARNESS_PROVIDER" and .key != "CLAUDE_TRANSPORT") | select(.key | test("^[A-Za-z_][A-Za-z0-9_]*$") | not) | .key' /tmp/swarm_config.json 2>/dev/null || true)
            if [ -n "$SKIPPED_NONIDENT" ]; then
                echo "[entrypoint] debug: skipping non-identifier config keys (not valid POSIX shell variable names, still available via headerConfigKeys): $(echo "$SKIPPED_NONIDENT" | tr '\n' ' ')"
            fi
            # A fresh mktemp file, not a fixed /tmp name: a worker-owned file of that
            # name can survive a restart, and root must not source it.
            SWARM_CONFIG_ENV=$(mktemp) || SWARM_CONFIG_ENV=""
            if [ -n "$SWARM_CONFIG_ENV" ] && swarm_config_env_lines /tmp/swarm_config.json > "$SWARM_CONFIG_ENV" 2>/dev/null; then
                set -a
                . "$SWARM_CONFIG_ENV"
                set +a
            fi
            [ -z "$SWARM_CONFIG_ENV" ] || rm -f "$SWARM_CONFIG_ENV"
            unset SWARM_CONFIG_ENV
            WITHHELD_COUNT=0
            for withheld_key in $(swarm_config_withheld_keys /tmp/swarm_config.json 2>/dev/null || true); do
                unset "$withheld_key" "SWARM_DEPLOYMENT_$withheld_key"
                WITHHELD_COUNT=$((WITHHELD_COUNT + 1))
            done
            if [ "$WITHHELD_COUNT" -gt 0 ]; then
                echo "[entrypoint] Kept $WITHHELD_COUNT config entries with exportToEnv=false out of the worker env"
            fi
            unset withheld_key WITHHELD_COUNT
        fi
        rm -f /tmp/swarm_config.json
    else
        echo "Warning: Could not fetch swarm config (API may not be ready)"
    fi
fi
# ---- End swarm config fetch ----

# agent-fs credentials are provisioned by the API-owned runner endpoint
# (`POST /api/fs/agent-credentials`) so workers never need the shared bootstrap
# key and never write credential rows directly from shell startup.

# Create .mcp.json in /workspace (project-level config) and pre-register the
# installed MCP servers' permission patterns (mcp__<name>__*) in settings.json.
# claude-managed is skipped inside the step: managed agents read MCP servers
# from the Agent definition (set by claude-managed-setup), not from a file.
#
# The API key goes over stdin, not argv, so it never shows up in `ps`.
# NOTE (issue #369): we intentionally do NOT bake resolved credentials (OAuth
# Bearers, env secrets, static headers) into /workspace/.mcp.json. The
# per-session dispatcher in src/providers/claude-adapter.ts re-fetches the
# installed server list on every session start and injects fresh credentials
# into a per-session MCP config via --mcp-config + --strict-mcp-config. Baking
# credentials here made OAuth re-auth, secret rotation, and install/uninstall
# silently fail to propagate until the worker was restarted.
# BEGIN configure_mcp_config (shell shim exercised by src/tests/entrypoint-mcp-config.test.ts)
configure_mcp_config() {
    printf '%s' "$API_KEY" | /usr/local/bin/bun --no-orphans \
        /usr/local/lib/agent-swarm/entrypoint-mcp-config.ts "$HOME" "/workspace" "$MCP_URL"
}
# END configure_mcp_config

configure_mcp_config

# Configure GitHub authentication if token is provided
echo ""
echo "=== GitHub Authentication ==="
# GITHUB_URL targets a GitHub Enterprise Server instance (default github.com).
# Same rules as src/utils/github-host.ts. An invalid value stops the boot rather
# than falling back to github.com and sending a GHES token to the public host.
# Errors never echo the value: userinfo or a path can carry a token.
GITHUB_WEB_URL="${GITHUB_URL%/}"
GITHUB_HOST_BARE="github.com"
if [ -n "$GITHUB_WEB_URL" ]; then
    case "$GITHUB_WEB_URL" in
        https://*|http://*) ;;
        *) echo "ERROR: GITHUB_URL must start with https://"; exit 1 ;;
    esac
    GITHUB_HOST_BARE=$(printf '%s' "${GITHUB_WEB_URL#*://}" | tr '[:upper:]' '[:lower:]')
    case "$GITHUB_HOST_BARE" in
        ""|*/*|*@*|*\?*|*#*) echo "ERROR: GITHUB_URL must be the instance root without credentials, e.g. https://ghe.example.com"; exit 1 ;;
    esac
    if [ "$GITHUB_HOST_BARE" = "www.github.com" ]; then GITHUB_HOST_BARE="github.com"; fi
fi
# GitHub App worker auth: when the API mints installation tokens (GITHUB_APP_ID,
# GITHUB_APP_PRIVATE_KEY and GITHUB_APP_INSTALLATION_ID on the API), git and gh
# fetch them through swarm-github-token, which falls back to GITHUB_TOKEN. The
# probe runs as the worker, with the env git and gh will have. Any other answer
# (404 = no App) keeps the PAT setup below exactly as before.
SWARM_GITHUB_TOKEN_BIN="${SWARM_GITHUB_TOKEN_BIN:-/usr/local/bin/swarm-github-token}"
GH_WRAPPER_LINK="${GH_WRAPPER_LINK:-/usr/local/bin/gh}"
GITHUB_APP_AUTH=""
# A restarted container keeps its filesystem: drop a wrapper link from an earlier App-mode boot.
if [ -L "$GH_WRAPPER_LINK" ]; then rm -f "$GH_WRAPPER_LINK"; fi
if [ -n "${AGENT_ID:-}" ] && [ -x "$SWARM_GITHUB_TOKEN_BIN" ] && \
    gosu worker env MCP_BASE_URL="$MCP_URL" "$SWARM_GITHUB_TOKEN_BIN" --app-only > /dev/null 2>&1; then
    GITHUB_APP_AUTH=1
fi
if [ -n "$GITHUB_TOKEN" ] || [ -n "$GITHUB_APP_AUTH" ]; then
    echo "Configuring GitHub authentication..."

    if [ "$GITHUB_HOST_BARE" != "github.com" ]; then
        # gh < 2.93.0 sends the auth header to non-GitHub TUF mirror hosts
        # (CVE-2026-48501, GHSA-8xvp-7hj6-mcj9).
        GH_VERSION=$(gh --version 2>/dev/null | sed -n 's/^gh version \([0-9][0-9.]*\).*/\1/p' | head -1)
        if [ -z "$GH_VERSION" ] || [ "$(printf '%s\n2.93.0\n' "$GH_VERSION" | sort -V | head -1)" != "2.93.0" ]; then
            echo "ERROR: GitHub Enterprise needs gh >= 2.93.0 (found: ${GH_VERSION:-none})"; exit 1
        fi
        # gh sends GH_TOKEN/GITHUB_TOKEN to github.com, so the GHES PAT moves to
        # GH_ENTERPRISE_TOKEN (GHES hosts only) and leaves the exported env.
        # The shell keeps GITHUB_TOKEN for the checks below. The runner applies
        # the same rule to session env (scopeGitHubTokenToEnterprise).
        export GH_HOST="$GITHUB_HOST_BARE"
        if [ -n "$GITHUB_TOKEN" ]; then
            export GH_ENTERPRISE_TOKEN="$GITHUB_TOKEN"
            export -n GITHUB_TOKEN
        fi
        unset GH_TOKEN
        # git: env-reading helper (same as GitLab below) in place of
        # `gh auth setup-git`, scoped to the GHES host; the token never lands in ~/.gitconfig.
        if [ -n "$GITHUB_APP_AUTH" ]; then
            git config --global --replace-all "credential.${GITHUB_WEB_URL%%://*}://${GITHUB_HOST_BARE}.helper" \
                "!$SWARM_GITHUB_TOKEN_BIN git-credential"
            # git passes the repo path to the helper only with useHttpPath; the
            # helper needs it to ask for that repository's installation.
            git config --global "credential.${GITHUB_WEB_URL%%://*}://${GITHUB_HOST_BARE}.useHttpPath" true
        else
            git config --global --replace-all "credential.${GITHUB_WEB_URL%%://*}://${GITHUB_HOST_BARE}.helper" \
                '!f() { test "$1" = get || exit 0; echo username=x-access-token; echo "password=${GH_ENTERPRISE_TOKEN}"; }; f'
        fi
        echo "GitHub Enterprise auth configured (host: $GH_HOST)"
    elif [ -n "$GITHUB_APP_AUTH" ]; then
        git config --global --replace-all "credential.https://github.com.helper" \
            "!$SWARM_GITHUB_TOKEN_BIN git-credential"
        git config --global "credential.https://github.com.useHttpPath" true
    else
        # gh CLI will automatically use GITHUB_TOKEN env var for API calls
        # Just need to configure git to use gh as credential helper
        gh auth setup-git
    fi
    if [ -n "$GITHUB_APP_AUTH" ]; then
        # gh reads only env or hosts.yml, so a wrapper ahead of /usr/bin/gh hands it a current token.
        ln -sf /usr/local/lib/agent-swarm/gh-app-auth-wrapper "$GH_WRAPPER_LINK"
        echo "GitHub App worker auth configured (installation tokens from the swarm API, GITHUB_TOKEN fallback)"
    fi

    # Set git user config for commits (use env vars or defaults)
    GIT_EMAIL="${GITHUB_EMAIL:-worker-agent@desplega.ai}"
    GIT_NAME="${GITHUB_NAME:-Worker Agent}"
    git config --global user.email "$GIT_EMAIL"
    git config --global user.name "$GIT_NAME"

    # Pin the identity at the environment level so repo-local config and
    # session-level `git config` writes cannot change commit identity.
    export GIT_AUTHOR_NAME="$GIT_NAME"
    export GIT_AUTHOR_EMAIL="$GIT_EMAIL"
    export GIT_COMMITTER_NAME="$GIT_NAME"
    export GIT_COMMITTER_EMAIL="$GIT_EMAIL"

    echo "GitHub authentication configured successfully"
    echo "Git user: $GIT_NAME <$GIT_EMAIL>"
else
    echo "WARNING: GITHUB_TOKEN not set - GitHub git push operations will fail"
fi
echo "=============================="

# BEGIN forgejo_git
# The worker uses its own repository-scoped secret. Keep its value out of
# argv, environment, .gitconfig and remote URLs. Never follow a redirect.
FORGEJO_CLONE_GLOB=""
if [ -n "${FORGEJO_ALLOWED_ORIGIN:-}" ]; then
    forgejo_origin=${FORGEJO_ALLOWED_ORIGIN%/}
    forgejo_host=${forgejo_origin#https://}
    forgejo_hostname=${forgejo_host%%:*}
    if [[ ! "$forgejo_origin" =~ ^https://[a-z0-9.-]+(:[0-9]+)?$ ]] ||
       [[ "$forgejo_hostname" =~ ^[0-9.]+$ || "$forgejo_hostname" == *. ]]; then
        echo "Invalid FORGEJO_ALLOWED_ORIGIN" >&2
        exit 1
    fi
    case "$forgejo_hostname" in
        localhost|github.com|www.github.com|gitlab.com|bitbucket.org|dev.azure.com|*.visualstudio.com|metadata.google.internal)
            echo "Reserved Forgejo host" >&2; exit 1 ;;
    esac
    for other_origin in "${GITHUB_URL:-}" "${GITLAB_URL:-}"; do
        other_host=${other_origin#*://}
        other_host=${other_host%%/*}
        if [[ -n "$other_host" && "${other_host%%:*}" == "$forgejo_hostname" ]]; then
            echo "Forgejo must use a dedicated host" >&2; exit 1
        fi
    done
    FORGEJO_CLONE_GLOB="$forgejo_origin/*"
    if [ -n "${FORGEJO_GIT_USER:-}" ]; then
        if [[ ! "$FORGEJO_GIT_USER" =~ ^[[:alnum:]_.-]+$ ]] ||
           [[ ! "${FORGEJO_GIT_REPO:-}" =~ ^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$ ]]; then
            echo "Invalid FORGEJO_GIT_USER or FORGEJO_GIT_REPO" >&2; exit 1
        fi
        # Git can match credential.<url> more broadly than the literal origin.
        # Recheck all fields on get, do nothing on store/erase and never
        # include the token in the helper command itself.
        git config --global "http.$forgejo_origin.followRedirects" false
        git config --global "credential.$forgejo_origin.useHttpPath" true
        git config --global --replace-all "credential.$forgejo_origin.helper" ""
        git config --global --add "credential.$forgejo_origin.helper" \
            '!f() {
                test "$1" = get || exit 0
                protocol= host= path= username=
                while IFS="=" read -r key value; do
                    case "$key" in
                        protocol) protocol=$value ;;
                        host) host=$value ;;
                        path) path=$value ;;
                        username) username=$value ;;
                    esac
                done
                test "$protocol" = https && test "https://$host" = "${FORGEJO_ALLOWED_ORIGIN%/}" || exit 0
                test -n "$FORGEJO_GIT_USER" && test -n "$FORGEJO_GIT_REPO" || exit 0
                test -z "$username" || test "$username" = "$FORGEJO_GIT_USER" || exit 0
                test "${path%.git}" = "$FORGEJO_GIT_REPO" || exit 0
                token=$(cat /run/secrets/forgejo_git_token) || exit 1
                case "$token" in ""|*[!a-zA-Z0-9_-]*) exit 1 ;; esac
                printf "username=%s\npassword=%s\n" "$FORGEJO_GIT_USER" "$token"
            }; f'
    fi
fi
# END forgejo_git

# Configure GitLab authentication if token is provided
echo ""
echo "=== GitLab Authentication ==="
if [ -n "$GITLAB_TOKEN" ] && ! command -v glab > /dev/null 2>&1; then
    echo "WARNING: GITLAB_TOKEN set but glab is not installed (slim image?) - GitLab integration disabled"
elif [ -n "$GITLAB_TOKEN" ]; then
    echo "Configuring GitLab authentication..."

    # Configure glab CLI with the token
    GITLAB_HOST="${GITLAB_URL:-https://gitlab.com}"
    # Strip protocol for glab host config
    GITLAB_HOST_BARE=$(echo "$GITLAB_HOST" | sed 's|https\?://||')
    echo "$GITLAB_TOKEN" | glab auth login --hostname "$GITLAB_HOST_BARE" --stdin 2>/dev/null || true

    # git: glab auth login stores no git credentials, so a plain git clone/push
    # over HTTPS to this host would have none. Same env-reading helper as Azure
    # DevOps below: the token never lands in ~/.gitconfig or a credential store.
    # GitLab accepts any non-empty username with a PAT as the password.
    # --replace-all: a restart or a startup hook's reset + helper pair can leave
    # several values for this origin, and a plain set fails on those under set -e.
    git config --global --replace-all "credential.${GITLAB_HOST%/}.helper" \
        '!f() { test "$1" = get || exit 0; echo username=oauth2; echo "password=${GITLAB_TOKEN}"; }; f'

    # Set git user config for GitLab commits (use GitLab-specific env vars or fall back to GitHub ones)
    GITLAB_GIT_EMAIL="${GITLAB_EMAIL:-${GITHUB_EMAIL:-worker-agent@desplega.ai}}"
    GITLAB_GIT_NAME="${GITLAB_NAME:-${GITHUB_NAME:-Worker Agent}}"
    # Only override git config if GitHub didn't set it already
    if [ -z "$GITHUB_TOKEN" ] && [ -z "${GITHUB_APP_AUTH:-}" ]; then
        git config --global user.email "$GITLAB_GIT_EMAIL"
        git config --global user.name "$GITLAB_GIT_NAME"
        export GIT_AUTHOR_NAME="$GITLAB_GIT_NAME"
        export GIT_AUTHOR_EMAIL="$GITLAB_GIT_EMAIL"
        export GIT_COMMITTER_NAME="$GITLAB_GIT_NAME"
        export GIT_COMMITTER_EMAIL="$GITLAB_GIT_EMAIL"
    fi

    echo "GitLab authentication configured successfully (host: $GITLAB_HOST_BARE)"
else
    echo "GITLAB_TOKEN not set - GitLab integration disabled for this worker"
fi
echo "=============================="

# Configure Azure DevOps authentication if a PAT is provided
echo ""
echo "=== Azure DevOps Authentication ==="
if [ -n "$AZURE_DEVOPS_TOKEN" ] && [ "${AZURE_DEVOPS_DISABLE:-false}" = "true" ]; then
    echo "AZURE_DEVOPS_DISABLE=true - Azure DevOps integration disabled for this worker"
elif [ -n "$AZURE_DEVOPS_TOKEN" ]; then
    echo "Configuring Azure DevOps authentication..."

    # git: a credential helper that reads the PAT from the environment when git
    # asks, so the token never lands in ~/.gitconfig or a credential store.
    # Azure Repos accept any username with a PAT as the password.
    for AZDO_URL in "https://dev.azure.com" "https://*.visualstudio.com"; do
        git config --global "credential.${AZDO_URL}.helper" \
            '!f() { test "$1" = get || exit 0; echo username=azure-devops; echo "password=${AZURE_DEVOPS_TOKEN}"; }; f'
    done

    # az: the azure-devops extension reads AZURE_DEVOPS_EXT_PAT, so no
    # `az devops login` (which would persist the PAT under ~/.azure), and the
    # AZURE_DEVOPS_EXT__DEFAULTS_ORGANIZATION env form of
    # `az devops configure --defaults organization=...` writes no file.
    if command -v az > /dev/null 2>&1; then
        export AZURE_DEVOPS_EXT_PAT="$AZURE_DEVOPS_TOKEN"
        if [ -n "$AZURE_DEVOPS_ORG_URL" ]; then
            export AZURE_DEVOPS_EXT__DEFAULTS_ORGANIZATION="$AZURE_DEVOPS_ORG_URL"
        fi
    else
        echo "WARNING: az is not installed (slim image?) - git access to Azure Repos works, az repos does not"
    fi

    # Set git user config for Azure DevOps commits (fall back like GitLab does)
    AZDO_GIT_EMAIL="${AZURE_DEVOPS_EMAIL:-${GITHUB_EMAIL:-worker-agent@desplega.ai}}"
    AZDO_GIT_NAME="${AZURE_DEVOPS_NAME:-${GITHUB_NAME:-Worker Agent}}"
    # Only override git config if GitHub/GitLab didn't set it already
    if [ -z "$GITHUB_TOKEN" ] && [ -z "${GITHUB_APP_AUTH:-}" ] && [ -z "$GITLAB_TOKEN" ]; then
        git config --global user.email "$AZDO_GIT_EMAIL"
        git config --global user.name "$AZDO_GIT_NAME"
        export GIT_AUTHOR_NAME="$AZDO_GIT_NAME"
        export GIT_AUTHOR_EMAIL="$AZDO_GIT_EMAIL"
        export GIT_COMMITTER_NAME="$AZDO_GIT_NAME"
        export GIT_COMMITTER_EMAIL="$AZDO_GIT_EMAIL"
    fi

    echo "Azure DevOps authentication configured successfully (org: ${AZURE_DEVOPS_ORG_URL:-unset})"
else
    echo "AZURE_DEVOPS_TOKEN not set - Azure DevOps integration disabled for this worker"
fi
echo "=============================="

# Configure Bitbucket Cloud authentication if a token is provided
echo ""
echo "=== Bitbucket Authentication ==="
if [ -n "$BITBUCKET_TOKEN" ] && [ "${BITBUCKET_DISABLE:-false}" = "true" ]; then
    echo "BITBUCKET_DISABLE=true - Bitbucket integration disabled for this worker"
elif [ -n "$BITBUCKET_TOKEN" ]; then
    echo "Configuring Bitbucket authentication..."

    # git: same env-reading helper as GitLab and Azure DevOps, so the token
    # never lands in ~/.gitconfig or a credential store. Bitbucket Cloud takes
    # the static username x-token-auth with an API token or an access token.
    # There is no Bitbucket CLI: REST calls use curl or fetch with a Bearer header.
    git config --global "credential.https://bitbucket.org.helper" \
        '!f() { test "$1" = get || exit 0; echo username=x-token-auth; echo "password=${BITBUCKET_TOKEN}"; }; f'

    # Set git user config for Bitbucket commits (fall back like GitLab does)
    BITBUCKET_GIT_EMAIL="${BITBUCKET_EMAIL:-${GITHUB_EMAIL:-worker-agent@desplega.ai}}"
    BITBUCKET_GIT_NAME="${BITBUCKET_NAME:-${GITHUB_NAME:-Worker Agent}}"
    # Only override git config if GitHub/GitLab/Azure DevOps didn't set it already
    if [ -z "$GITHUB_TOKEN" ] && [ -z "${GITHUB_APP_AUTH:-}" ] && [ -z "$GITLAB_TOKEN" ] && [ -z "$AZURE_DEVOPS_TOKEN" ]; then
        git config --global user.email "$BITBUCKET_GIT_EMAIL"
        git config --global user.name "$BITBUCKET_GIT_NAME"
        export GIT_AUTHOR_NAME="$BITBUCKET_GIT_NAME"
        export GIT_AUTHOR_EMAIL="$BITBUCKET_GIT_EMAIL"
        export GIT_COMMITTER_NAME="$BITBUCKET_GIT_NAME"
        export GIT_COMMITTER_EMAIL="$BITBUCKET_GIT_EMAIL"
    fi

    echo "Bitbucket authentication configured successfully (host: bitbucket.org)"
else
    echo "BITBUCKET_TOKEN not set - Bitbucket integration disabled for this worker"
fi
echo "=============================="

# ---- Auto-clone registered repos ----
# BEGIN prepare_clone_target
# A clone killed mid-way on a persistent workspace leaves a non-empty dir with no
# .git, and `git clone` into it fails on every boot. Move it aside (never delete:
# it may hold someone's work) so the clone can run. The repo parent is
# worker-writable across boots, so refuse a path that resolves through a
# symlink and move as worker: root never relocates anything a worker could
# point it at.
prepare_clone_target() {
    local dir="$1"
    if [ "$(realpath -m -- "$dir" 2>/dev/null)" != "$dir" ]; then
        echo "  Warning: not recovering ${dir}: it resolves through a symlink"
        return 0
    fi
    if [ -d "$dir" ] && [ ! -e "$dir/.git" ] && [ -n "$(ls -A "$dir" 2>/dev/null)" ]; then
        local aside="${dir}.incomplete-$(date +%s)"
        gosu worker mv -T -- "$dir" "$aside" && echo "  Moved incomplete clone ${dir} to ${aside}"
    fi
}
# END prepare_clone_target
echo ""
echo "=== Repo Auto-Clone ==="
if [ -n "$AGENT_ID" ]; then
    echo "Fetching registered repos from API..."
    if curl -s -f -H "Authorization: Bearer ${API_KEY}" \
       -H "X-Agent-ID: ${AGENT_ID}" \
       "${MCP_URL}/api/repos?autoClone=true" \
       > /tmp/swarm_repos.json 2>/dev/null; then

        REPO_COUNT=$(jq '.repos | length' /tmp/swarm_repos.json 2>/dev/null || echo "0")
        if [ "$REPO_COUNT" -gt 0 ]; then
            echo "Found $REPO_COUNT repos to clone..."

            jq -c '.repos[]' /tmp/swarm_repos.json | while read -r repo; do
                REPO_URL=$(echo "$repo" | jq -r '.url')
                REPO_NAME=$(echo "$repo" | jq -r '.name')
                REPO_BRANCH=$(echo "$repo" | jq -r '.defaultBranch // "main"')
                REPO_DIR=$(echo "$repo" | jq -r '.clonePath')
                REPO_HOOKS_ENABLED=$(echo "$repo" | jq -r '.hooks.enabled // false')

                # Match the runner's leading-dash check before using repo fields as arguments.
                if [[ "$REPO_URL" == -* || "$REPO_DIR" == -* || "$REPO_BRANCH" == -* ]]; then
                    echo "  Skipping ${REPO_NAME}: url, clonePath and branch must not start with '-'"
                    continue
                fi

                # Ensure parent directory exists and is owned by worker so the
                # gosu-dropped clone/pull below can write into it. Lenient chown
                # mirrors the pattern used for /workspace/personal subdirs above.
                mkdir -p "$(dirname "$REPO_DIR")"
                chown_no_follow "$(dirname "$REPO_DIR")"

                # Run clone/pull as the worker user so .git ends up worker-owned
                # — otherwise the runner (post-gosu) hits "dubious ownership".
                # gosu inherits env, so GH_TOKEN/GITHUB_TOKEN propagate to gh.
                if [ -d "${REPO_DIR}/.git" ]; then
                    echo "  Syncing ${REPO_NAME} (${REPO_BRANCH}) at ${REPO_DIR}..."
                    # Auto-cloned default branches are disposable tracking checkouts.
                    # Keep feature branches and dirty worktrees untouched; clean default
                    # branches are reset to origin so local swarm-autostash commits do
                    # not permanently block startup updates.
                    # Fields go in as positional args, never spliced into the script.
                    gosu worker bash -c 'cd -- "$1" && \
                        CURRENT_BRANCH=$(git branch --show-current) && \
                        if [ "$CURRENT_BRANCH" != "$2" ]; then \
                            echo "    Skipping sync: checked out on" "$CURRENT_BRANCH"; \
                            exit 0; \
                        fi && \
                        if ! git diff --quiet || ! git diff --cached --quiet; then \
                            echo "    Skipping sync: worktree has local changes"; \
                            exit 0; \
                        fi && \
                        git fetch origin "$2" --prune && \
                        git reset --hard "origin/$2"' bash "$REPO_DIR" "$REPO_BRANCH" || echo "  Warning: Could not sync ${REPO_NAME}"
                else
                    prepare_clone_target "$REPO_DIR"
                    echo "  Cloning ${REPO_NAME} to ${REPO_DIR} (branch: ${REPO_BRANCH})..."
                    # gh only speaks GitHub: it cannot parse Azure Repos URLs (…/_git/…)
                    # or Bitbucket URLs, and POSTs GitHub GraphQL queries to GitLab hosts. Plain git uses the
                    # credential helpers configured above. GitLab = gitlab.com / gitlab.*
                    # (same rule as detectVcsProvider) or a self-hosted GITLAB_URL whose
                    # hostname has no "gitlab." in it (empty glob when GITLAB_URL is unset).
                    GITLAB_URL_GLOB="${GITLAB_URL:+${GITLAB_URL%/}/*}"
                    case "$REPO_URL" in
                        $FORGEJO_CLONE_GLOB|*dev.azure.com*|*.visualstudio.com*|*bitbucket.org*|*gitlab.*|$GITLAB_URL_GLOB) gosu worker git clone --branch "$REPO_BRANCH" --single-branch -- "$REPO_URL" "$REPO_DIR" ;;
                        *) gosu worker gh repo clone "$REPO_URL" "$REPO_DIR" -- --branch "$REPO_BRANCH" --single-branch ;;
                    esac || echo "  Warning: Could not clone ${REPO_NAME}"
                fi

                if [ "$REPO_HOOKS_ENABLED" = "true" ]; then
                    # host/owner/name, the same normalization as prek-template-pre-push.
                    # shortcut: only autoClone repos are listed; a hooks-enabled repo with
                    # autoClone=false still gets hooks in its clonePath via the runner, not
                    # in ad-hoc clones. Upgrade by listing from /api/repos without the filter.
                    REPO_HOOK_SLUG=$(printf '%s\n' "$REPO_URL" | sed -e 's#^[A-Za-z+]*://##' -e 's#^[^@/]*@##' -e 's#:#/#' -e 's#\.git$##' -e 's#/*$##' | tr 'A-Z' 'a-z')
                    git config --system --add agent-swarm.prekHookRepo "$REPO_HOOK_SLUG" 2>/dev/null || true
                fi
                if [ "$REPO_HOOKS_ENABLED" = "true" ] && [ -d "${REPO_DIR}/.git" ]; then
                    gosu worker /usr/local/bin/install-repo-hooks.sh "$REPO_DIR" "$REPO_NAME" || echo "  Warning: Could not install git hooks for ${REPO_NAME}"
                fi
            done
        else
            echo "No repos registered for auto-clone"
        fi
        rm -f /tmp/swarm_repos.json
    else
        echo "Warning: Could not fetch repos (API may not be ready)"
    fi
else
    echo "Skipping repo clone (no AGENT_ID)"
fi
echo "==============================="


# Find existing startup script in /workspace (start-up.sh, .bash, .js, .ts, .bun, or bare).
# A symlink counts too, even a dangling one, so the root-side compose below can skip it.
find_startup_script() {
    for pattern in start-up.sh start-up.bash start-up.js start-up.ts start-up.bun start-up; do
        if [ -f "/workspace/${pattern}" ] || [ -L "/workspace/${pattern}" ]; then
            echo "/workspace/${pattern}"
            return 0
        fi
    done
    return 1
}


# ---- Fetch and compose setup scripts from API ----
if [ -n "$AGENT_ID" ]; then
    echo ""
    echo "=== Setup Script Fetch ==="
    echo "Fetching setup scripts from API..."
    if curl -s -f -H "Authorization: Bearer ${API_KEY}" \
       -H "X-Agent-ID: ${AGENT_ID}" \
       "${MCP_URL}/api/agents/${AGENT_ID}/setup-script" \
       > /tmp/setup_scripts.json 2>/dev/null; then

        GLOBAL_SCRIPT=$(jq -r '.globalSetupScript // empty' /tmp/setup_scripts.json 2>/dev/null)
        AGENT_SCRIPT=$(jq -r '.setupScript // empty' /tmp/setup_scripts.json 2>/dev/null)

        if [ -n "$GLOBAL_SCRIPT" ]; then
            echo "Executing global setup script as root..."
            GLOBAL_TEMP_FILE=$(mktemp)
            echo "#!/bin/bash" > "$GLOBAL_TEMP_FILE"
            echo "$GLOBAL_SCRIPT" >> "$GLOBAL_TEMP_FILE"
            chmod +x "$GLOBAL_TEMP_FILE"
            GLOBAL_EXIT_CODE=0
            "$GLOBAL_TEMP_FILE" || GLOBAL_EXIT_CODE=$?
            rm -f "$GLOBAL_TEMP_FILE"
            if [ "$GLOBAL_EXIT_CODE" -ne 0 ]; then
                echo ""
                echo "ERROR: Global setup script failed with exit code $GLOBAL_EXIT_CODE"
                if [ "${STARTUP_SCRIPT_STRICT:-false}" = "true" ]; then
                    echo "STARTUP_SCRIPT_STRICT=true - Exiting..."
                    exit "$GLOBAL_EXIT_CODE"
                else
                    echo "STARTUP_SCRIPT_STRICT=false - Continuing despite global setup error..."
                fi
            fi
        fi

        if [ -n "$GLOBAL_SCRIPT" ] || [ -n "$AGENT_SCRIPT" ]; then
            EXISTING_STARTUP=$(find_startup_script) || true

            if [ -n "$EXISTING_STARTUP" ] && [ -L "$EXISTING_STARTUP" ]; then
                # /workspace is worker-owned, so root never reads or writes through a link there.
                echo "Warning: not updating ${EXISTING_STARTUP}: it is a symlink"
            elif [ -n "$EXISTING_STARTUP" ]; then
                # Prepend to existing file (preserve operator content)
                echo "Prepending agent setup script to existing ${EXISTING_STARTUP}..."
                TEMP_FILE=$(mktemp)
                echo "#!/bin/bash" > "$TEMP_FILE"
                # Agent script goes between markers (synced back to DB by hooks).
                # Global setup is executed separately as root above and must not
                # be included in the worker-executed startup file.
                if [ -n "$AGENT_SCRIPT" ]; then
                    echo "# === Agent-managed setup (from DB) ===" >> "$TEMP_FILE"
                    echo "$AGENT_SCRIPT" >> "$TEMP_FILE"
                    echo "# === End agent-managed setup ===" >> "$TEMP_FILE"
                fi
                echo "" >> "$TEMP_FILE"
                # Strip shebang, global section, and existing marker sections from original
                sed '1{/^#!/d;}' "$EXISTING_STARTUP" \
                    | sed '/^# --- Global setup script ---$/,/^$/d' \
                    | sed '/^# === Agent-managed setup (from DB) ===$/,/^# === End agent-managed setup ===$/d' \
                    >> "$TEMP_FILE"
                mv "$TEMP_FILE" "$EXISTING_STARTUP"
                # mktemp creates the temp file 0600; mv keeps that mode, and `chmod +x`
                # would leave it 0711 (root-owned, unreadable by the worker uid that
                # has to `head` and run it). Set the full mode explicitly.
                chmod 755 "$EXISTING_STARTUP"
            elif [ -n "$AGENT_SCRIPT" ]; then
                # Create new start-up.sh
                echo "Creating /workspace/start-up.sh from agent setup script..."
                echo "#!/bin/bash" > /workspace/start-up.sh
                echo "# === Agent-managed setup (from DB) ===" >> /workspace/start-up.sh
                echo "$AGENT_SCRIPT" >> /workspace/start-up.sh
                echo "# === End agent-managed setup ===" >> /workspace/start-up.sh
                chmod 755 /workspace/start-up.sh
            fi
            echo "Setup scripts prepared (global root hook: $([ -n "$GLOBAL_SCRIPT" ] && echo "yes" || echo "no"), agent worker hook: $([ -n "$AGENT_SCRIPT" ] && echo "yes" || echo "no"))"
        else
            echo "No setup scripts configured"
        fi
        rm -f /tmp/setup_scripts.json
    else
        echo "Warning: Could not fetch setup scripts (API may not be ready)"
    fi
    echo "==============================="
fi
# ---- End setup script fetch ----


echo ""
echo "=== Workspace Initialization ==="

# Create todos.md if it doesn't exist
PERSONAL_DIR="/workspace/personal"
if [ ! -f "$PERSONAL_DIR/todos.md" ]; then
    echo "Creating personal todos.md..."
    cat > "$PERSONAL_DIR/todos.md" << EOF || echo "Warning: Could not create todos.md (disk may not be mounted)"
# My TODOs

## Current
- [ ] <task here>
EOF
else
    echo "Personal todo.md already exists, skipping creation"
fi

# Set up per-agent directories on the shared disk (requires AGENT_ID at runtime)
# Each agent gets exclusive write access to its own subdirectories under each
# category (thoughts, memory, downloads, misc). All agents can read everything
# via the --shared mount.
if [ -n "$AGENT_ID" ]; then
    AGENT_SHARED="/workspace/shared"

    echo "Setting up per-agent directories for $AGENT_ID..."

    for category in "thoughts" "memory" "downloads" "misc"; do
        AGENT_DIR="$AGENT_SHARED/$category/$AGENT_ID"

        # Create our subdir. Entrypoint runs as root, so no sudo needed.
        mkdir -p "$AGENT_DIR" 2>/dev/null || true

        chown worker:worker "$AGENT_DIR" 2>/dev/null || true
    done

    # Create standard subdirectories (within owned dirs, always succeeds)
    mkdir -p "$AGENT_SHARED/thoughts/$AGENT_ID/plans"
    mkdir -p "$AGENT_SHARED/thoughts/$AGENT_ID/research"
    mkdir -p "$AGENT_SHARED/thoughts/$AGENT_ID/brainstorms"
    mkdir -p "$AGENT_SHARED/downloads/$AGENT_ID/slack"

    echo "Per-agent directories ready for $AGENT_ID"
fi

echo "==============================="
echo ""

# --- Skill sync ---
echo "=== Skill Sync ==="
if [ "$HARNESS_PROVIDER" = "claude-managed" ]; then
    # Managed agents read skills from the Agent definition (uploaded via API
    # by claude-managed-setup), NOT from the local filesystem. Skip the sync.
    echo "[entrypoint] Skipping skill sync (claude-managed reads skills from agent definition)"
elif [ -n "$AGENT_ID" ] && [ -n "$API_KEY" ] && [ -n "$MCP_BASE_URL" ]; then
    echo "[entrypoint] Syncing skills to filesystem..."
    SKILLS_RESPONSE=$(curl -s -f -H "Authorization: Bearer ${API_KEY}" \
        -H "X-Agent-ID: ${AGENT_ID}" \
        "${MCP_BASE_URL}/api/agents/${AGENT_ID}/skills" 2>/dev/null) || true

    if [ -n "$SKILLS_RESPONSE" ]; then
        # Write simple skills to ~/.claude/skills/, ~/.pi/agent/skills/ and ~/.codex/skills/
        SKILL_HOME=$(realpath -m -- "$HOME")
        echo "$SKILLS_RESPONSE" | jq -r '.skills[] | select(.isComplex == false) | select(.content != "") | @base64' 2>/dev/null | while read -r skill_b64; do
            SKILL_NAME=$(echo "$skill_b64" | base64 -d | jq -r '.name')
            SKILL_CONTENT=$(echo "$skill_b64" | base64 -d | jq -r '.content')

            if [ -n "$SKILL_NAME" ] && [ "$SKILL_NAME" != "null" ]; then
                # Same rule as the runner-side writer (src/utils/skill-fs-writer.ts).
                SKILL_NAME=$(printf '%s' "$SKILL_NAME" | tr -c 'a-zA-Z0-9_-' '_')
                for skill_dir in "$SKILL_HOME/.claude/skills/$SKILL_NAME" "$SKILL_HOME/.pi/agent/skills/$SKILL_NAME" "$SKILL_HOME/.codex/skills/$SKILL_NAME" "$SKILL_HOME/.gemini/config/skills/$SKILL_NAME"; do
                    # The skill trees are worker-owned, so skip a path that resolves through a symlink.
                    if [ "$(realpath -m -- "$skill_dir/SKILL.md")" != "$skill_dir/SKILL.md" ]; then
                        echo "[entrypoint] Warning: not syncing ${skill_dir}/SKILL.md: it resolves through a symlink"
                        continue
                    fi
                    mkdir -p "$skill_dir"
                    echo "$SKILL_CONTENT" > "$skill_dir/SKILL.md"
                done
                echo "[entrypoint] Synced skill: $SKILL_NAME"
            fi
        done

        # Install legacy complex remote skills via npx. DB-backed complex skills
        # (no sourceRepo, such as every seeded skill) are synced through
        # /api/skills/sync-filesystem, so they need nothing here.
        echo "$SKILLS_RESPONSE" | jq -r '.skills[] | select(.isComplex == true) | (.sourceRepo // "") | select(. != "")' 2>/dev/null | while read -r repo; do
            npx skills add "$repo" -a claude-code -a pi -a codex -g -y 2>&1 || echo "[entrypoint] Warning: failed to install complex skill from $repo" >&2
        done

        echo "[entrypoint] Skill sync complete"
    else
        echo "[entrypoint] No skills response from API (server may still be booting)"
    fi
else
    echo "[entrypoint] Skipping skill sync (missing AGENT_ID, API_KEY, or MCP_BASE_URL)"
fi

# Reclaim skill directories for the worker user. The entrypoint runs as root
# with HOME=/home/worker, so mkdir/cp above creates root-owned dirs. Without
# this chown the runner-side skill-fs-writer (running as worker) gets EACCES on
# every write attempt — ~165 errors per container per day.
chown -R worker:worker /home/worker/.claude/skills 2>/dev/null || true
chown -R worker:worker /home/worker/.pi/agent/skills 2>/dev/null || true
chown -R worker:worker /home/worker/.codex/skills 2>/dev/null || true
chown -R worker:worker /home/worker/.gemini 2>/dev/null || true
chown -R worker:worker /home/worker/.agents/skills 2>/dev/null || true

echo ""

# Reclaim /home/worker/.local for worker before dropping privileges.
# This entrypoint runs as root with HOME=/home/worker, so anything root wrote
# into .local would otherwise block worker-side mkdir into .local/share.
chown -R worker:worker /home/worker/.local 2>/dev/null || true

# Reclaim the glab config for worker. `glab auth login` above runs as root and
# creates this directory root-owned (0750, files 0600), so every glab call by
# worker, even `glab --version`, fails with "permission denied".
chown -R worker:worker /home/worker/.config/glab-cli 2>/dev/null || true

# Reclaim /home/worker/.claude for worker before dropping privileges.
# The harness runs `mkdir /home/worker/.claude/session-env/<session-id>` as the
# worker user before spawning each shell. If root wrote into .claude earlier in
# this entrypoint (settings.json, skills/) and left the tree root-owned, that
# mkdir fails with EACCES and NO shell ever starts — every task in the container
# dies at harness setup. Reclaiming the whole tree keeps session-env (and
# anything else the harness writes under .claude) writable by worker. The
# narrower .claude/skills chown above is now subsumed by this but is kept for
# documentation of the skill-fs-writer intent.
chown -R worker:worker /home/worker/.claude 2>/dev/null || true

# Optional: initialize a local PostgreSQL 18 cluster before dropping privileges.
# command -v guard: postgres/redis servers only ship in the full image — on the
# slim image these flags log a warning instead of killing the boot (set -e).
if [ "${SWARM_DEP_POSTGRES_ENABLED:-false}" = "true" ]; then
  if [ -x /usr/lib/postgresql/18/bin/initdb ]; then
    /usr/local/bin/init-local-postgres.sh
  else
    echo "WARNING: SWARM_DEP_POSTGRES_ENABLED=true but PostgreSQL is not installed (slim image?) - skipping"
  fi
fi

# Optional: start a local Redis server before dropping privileges.
if [ "${SWARM_DEP_REDIS_ENABLED:-false}" = "true" ]; then
  if command -v redis-server > /dev/null 2>&1; then
    /usr/local/bin/init-local-redis.sh
  else
    echo "WARNING: SWARM_DEP_REDIS_ENABLED=true but Redis is not installed (slim image?) - skipping"
  fi
fi

WORKER_BOOTSTRAP="/tmp/agent-swarm-worker-entrypoint.sh"
# Remove a stale copy from a previous start of this container first. The file is
# chowned to `worker` below, and /tmp is a sticky world-writable directory, so on
# hosts with fs.protected_regular=2 (Ubuntu 24.04 default, not namespaced) even
# root cannot O_CREAT-open it again: the restart loops on "Permission denied".
# Unlink is allowed, so regenerate from scratch on every start.
rm -f "$WORKER_BOOTSTRAP"
cat > "$WORKER_BOOTSTRAP" <<'EOF'
#!/bin/bash
set -e

find_startup_script() {
    for pattern in start-up.sh start-up.bash start-up.js start-up.ts start-up.bun start-up; do
        if [ -f "/workspace/${pattern}" ]; then
            echo "/workspace/${pattern}"
            return 0
        fi
    done
    return 1
}

run_startup_script() {
    local role="${AGENT_ROLE:-worker}"
    local startup_script_strict="${STARTUP_SCRIPT_STRICT:-false}"
    local startup_script=""
    local exit_code=0

    echo ""
    echo "=== Startup Script Detection (${role}) ==="

    startup_script=$(find_startup_script) || true

    if [ -z "$startup_script" ]; then
        echo "No startup script found (looked for /workspace/start-up.*)"
        echo "Skipping startup script execution"
        return 0
    fi

    echo "Found startup script: $startup_script"
    echo "Executing startup script as user: $(id -un) (uid $(id -u))"

    if [ ! -x "$startup_script" ]; then
        echo "Script is not executable, checking for shebang..."
    fi

    local first_line
    first_line=$(head -n 1 "$startup_script")

    if [[ "$first_line" =~ ^#! ]]; then
        local interpreter
        interpreter="${first_line#\#!}"
        interpreter=$(echo "$interpreter" | xargs)
        echo "Detected shebang interpreter: $interpreter"

        if [[ "$interpreter" =~ ^/usr/bin/env ]]; then
            local actual_interpreter
            actual_interpreter=$(echo "$interpreter" | awk '{print $2}')
            echo "Using env interpreter: $actual_interpreter"
            interpreter="$actual_interpreter"
        fi

        echo "Executing startup script with interpreter: $interpreter"
        $interpreter "$startup_script" || exit_code=$?
    else
        local extension
        extension="${startup_script##*.}"
        echo "No shebang found, inferring from extension: .$extension"

        case "$extension" in
            sh|bash)
                echo "Executing with bash..."
                bash "$startup_script" || exit_code=$?
                ;;
            js)
                echo "Executing with node..."
                node "$startup_script" || exit_code=$?
                ;;
            ts)
                echo "Executing with bun (TypeScript)..."
                bun run "$startup_script" || exit_code=$?
                ;;
            bun)
                echo "Executing with bun..."
                bun run "$startup_script" || exit_code=$?
                ;;
            *)
                if [ -x "$startup_script" ]; then
                    echo "Executing directly (executable bit set)..."
                    "$startup_script" || exit_code=$?
                else
                    echo "WARNING: Unknown extension and not executable, trying bash..."
                    bash "$startup_script" || exit_code=$?
                fi
                ;;
        esac
    fi

    if [ "$exit_code" -ne 0 ]; then
        echo ""
        echo "WARNING: Startup script failed with exit code $exit_code"
        echo "Per-agent setupScript / /workspace/start-up.* now runs as the unprivileged worker user since v1.106.0."
        echo "This was a security fix for the setupScript privilege boundary; passwordless sudo was also removed."
        echo "Move root-requiring steps to the global SETUP_SCRIPT config or into the worker image."
        echo "For user-level setup, prefer worker-owned installs such as 'bun i -g' or an npm prefix under \$HOME."
        echo "Set STARTUP_SCRIPT_STRICT=true to restore fail-fast startup-script behavior."

        if [ "$startup_script_strict" = "true" ]; then
            echo "STARTUP_SCRIPT_STRICT=true - Exiting..."
            exit "$exit_code"
        else
            echo "STARTUP_SCRIPT_STRICT=false - Continuing despite startup script error..."
        fi
    else
        echo "Startup script completed successfully"
    fi
}

run_startup_script

# Secret config rows the startup script could use but the runner must not
# inherit (computed by docker-entrypoint.sh). The runner re-resolves config
# per task and hands each harness only the secrets it needs.
for withheld_key in ${AGENT_SWARM_WITHHELD_ENV:-}; do
    unset "$withheld_key"
done
unset AGENT_SWARM_WITHHELD_ENV withheld_key

role="${AGENT_ROLE:-worker}"
echo "Starting $role..."
exec /usr/local/bin/agent-swarm "$role" "$@"
EOF
chmod 755 "$WORKER_BOOTSTRAP"
chown worker:worker "$WORKER_BOOTSTRAP" 2>/dev/null || true

# Run the agent using compiled binary.
#
# `tini` is prepended so PID 1 is a real init. The agent-swarm process spawns
# the harness (Claude/Codex/pi) as a direct child — which Bun reaps — but the
# harness in turn spawns grandchildren (npm, esbuild, headless chrome,
# next-server, ffmpeg, git ...) while running agent tasks. When a grandchild
# outlives its immediate parent it is reparented to PID 1. Without an init at
# PID 1, those orphans become unreaped zombies that accumulate for the life of
# the container (one per orphaned grandchild, unbounded over uptime). tini
# calls waitpid(-1) and reaps every orphan, and forwards signals to the worker.
exec tini -- gosu worker env PATH="$WORKER_PATH" "$WORKER_BOOTSTRAP" "$@"
