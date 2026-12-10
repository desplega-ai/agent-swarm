#!/usr/bin/env bash
# SPIKE (auth-server): run the five services as plain processes, no Docker.
# This is how the evidence in SPIKE.md was recorded.
#
#   AGENT_FS_DIR=../agent-fs spike/run-native.sh start   # agent-fs checkout on spike/auth-server
#   MAILPIT_BIN=/path/to/mailpit AGENT_FS_DIR=../agent-fs spike/run-native.sh start   # same, with email on
#   spike/run-native.sh stop
#
# Needs: bun >= 1.4, node 22, `bun install` in both repos and in apps/auth,
# `pnpm install` in $AGENT_FS_DIR/live. State and logs go to $SPIKE_RUN_DIR.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
AGENT_FS_DIR="$(cd "${AGENT_FS_DIR:-$ROOT/../agent-fs}" && pwd)"
RUN="${SPIKE_RUN_DIR:-/tmp/swarm-auth-spike}"

# Browser-facing URLs. Throwaway local secrets.
AUTH_URL=http://localhost:3033
SWARM_API_URL=http://localhost:3013
SWARM_UI_URL=http://localhost:5274
AGENT_FS_API_URL=http://localhost:7433
AGENT_FS_LIVE_URL=http://localhost:5173
OPERATOR_EMAIL="${SWARM_OPERATOR_EMAIL:-operator@swarm.test}"
AUTH_SECRET="${AUTH_SECRET:-spike-local-secret-0123456789abcdef0123456789abcdef}"
SERVICE_SECRET="${AUTH_SERVICE_SECRET:-spike-local-service-secret-0123456789abcdef}"
API_KEY="${API_KEY:-spike-operator-key-0123456789}"
# Email is opt-in. MAILPIT_BIN starts a local SMTP catcher (inbox at :8025) and points the
# auth server at it. Or pass MAIL_FROM with MAIL_SMTP_URL or MAIL_RESEND_API_KEY for a real provider.
MAILPIT_URL=http://localhost:8025

# Start one service in a clean environment: nothing from the calling shell
# (other swarms' URLs or keys) leaks in. Usage: spawn <name> <dir> VAR=value... command...
spawn() {
  local name="$1" dir="$2"; shift 2
  ( cd "$dir" && exec env -i PATH="$PATH" HOME="$RUN/home" TMPDIR="${TMPDIR:-/tmp}" "$@" ) \
    > "$RUN/$name.log" 2>&1 < /dev/null &
  echo $! > "$RUN/$name.pid"
}

wait_for() { # url, name
  for _ in $(seq 1 90); do curl -sf -o /dev/null "$1" && return 0; sleep 1; done
  echo "[spike] $2 did not come up: see $RUN/$2.log" >&2; exit 1
}

start() {
  mkdir -p "$RUN/home" "$RUN/swarm" "$RUN/agent-fs"
  echo "$API_KEY" > "$RUN/api-key.txt"

  if [ -n "${MAILPIT_BIN:-}" ]; then
    spawn mailpit "$RUN" "$MAILPIT_BIN" --smtp 127.0.0.1:1025 --listen 127.0.0.1:8025
    wait_for $MAILPIT_URL/readyz mailpit
    MAIL_FROM="Swarm <no-reply@swarm.test>" MAIL_SMTP_URL=smtp://127.0.0.1:1025
  fi

  spawn auth "$ROOT/apps/auth" AUTH_PORT=3033 AUTH_URL=$AUTH_URL AUTH_SECRET="$AUTH_SECRET" \
    AUTH_SERVICE_SECRET="$SERVICE_SECRET" AUTH_DB_PATH="$RUN/auth.sqlite" \
    AUTH_BOOTSTRAP_EMAIL="$OPERATOR_EMAIL" AUTH_BOOTSTRAP_LINK_FILE="$RUN/operator-setup-link.txt" \
    SWARM_API_URL=$SWARM_API_URL SWARM_UI_URL=$SWARM_UI_URL \
    AGENT_FS_API_URL=$AGENT_FS_API_URL AGENT_FS_LIVE_URL=$AGENT_FS_LIVE_URL \
    MAIL_FROM="${MAIL_FROM:-}" MAIL_SMTP_URL="${MAIL_SMTP_URL:-}" MAIL_RESEND_API_KEY="${MAIL_RESEND_API_KEY:-}" \
    bun src/server.ts
  wait_for $AUTH_URL/healthz auth

  spawn agent-fs "$AGENT_FS_DIR" AGENT_FS_HOME="$RUN/agent-fs" AGENT_FS_STORAGE_PROVIDER=local \
    AGENT_FS_LOCAL_ROOT="$RUN/agent-fs/storage" AGENT_FS_APP_URL=$AGENT_FS_LIVE_URL \
    AGENT_FS_PUBLIC_URL=$AGENT_FS_API_URL EMBEDDING_PROVIDER=openai EMBEDDING_API_KEY= OPENAI_API_KEY= \
    SERVER_PORT=7433 SERVER_HOST=127.0.0.1 \
    AGENT_FS_OIDC_ISSUER=$AUTH_URL AGENT_FS_OIDC_AUDIENCE=$AGENT_FS_API_URL AGENT_FS_OIDC_CLIENT_ID=agent-fs-live \
    bun run packages/cli/src/index.ts server
  wait_for $AGENT_FS_API_URL/health agent-fs

  spawn api "$ROOT" PORT=3013 API_KEY="$API_KEY" DATABASE_PATH="$RUN/swarm/swarm.sqlite" NODE_ENV=development \
    DESPLEGA_TELEMETRY_ENV=test ANONYMIZED_TELEMETRY=false \
    SLACK_DISABLE=true GITHUB_DISABLE=true LINEAR_DISABLE=true JIRA_DISABLE=true AGENTMAIL_DISABLE=true \
    APP_URL=$SWARM_UI_URL MCP_BASE_URL=$SWARM_API_URL PUBLIC_MCP_BASE_URL=$SWARM_API_URL \
    CORS_ALLOWED_ORIGINS="$SWARM_UI_URL,$AGENT_FS_LIVE_URL" \
    AGENT_FS_API_URL=$AGENT_FS_API_URL AGENT_FS_PUBLIC_URL=$AGENT_FS_API_URL AGENT_FS_LIVE_URL=$AGENT_FS_LIVE_URL \
    SWARM_OIDC_ISSUER=$AUTH_URL SWARM_OIDC_AUDIENCE=$SWARM_API_URL SWARM_OIDC_CLIENT_ID=swarm-ui \
    SWARM_AUTH_SERVICE_SECRET="$SERVICE_SECRET" SWARM_OPERATOR_EMAIL="$OPERATOR_EMAIL" \
    bun --expose-gc src/http.ts
  wait_for $SWARM_API_URL/health api

  # The dashboard build knows the API URL only. No key.
  spawn ui "$ROOT/apps/ui" VITE_SWARM_API_URL=$SWARM_API_URL \
    node "$ROOT/node_modules/vite/bin/vite.js" --port 5274 --strictPort --host 127.0.0.1
  spawn live "$AGENT_FS_DIR/live" VITE_DEFAULT_API_URL=$AGENT_FS_API_URL \
    node node_modules/vite/bin/vite.js --port 5173 --strictPort --host 127.0.0.1
  wait_for $SWARM_UI_URL/ ui
  wait_for $AGENT_FS_LIVE_URL/ live

  echo
  echo "[spike] dashboard        $SWARM_UI_URL"
  echo "[spike] agent-fs live    $AGENT_FS_LIVE_URL"
  echo "[spike] auth server      $AUTH_URL  (issuer)"
  [ -n "${MAILPIT_BIN:-}" ] && echo "[spike] mail inbox       $MAILPIT_URL  (mailpit catches every email)"
  if [ -f "$RUN/operator-setup-link.txt" ]; then
    echo "[spike] first run: set up $OPERATOR_EMAIL here:"
    echo "[spike]   $(cat "$RUN/operator-setup-link.txt")"
  fi
}

stop() {
  for name in auth agent-fs api ui live mailpit; do
    [ -f "$RUN/$name.pid" ] && kill "$(cat "$RUN/$name.pid")" 2>/dev/null || true
    rm -f "$RUN/$name.pid"
  done
}

case "${1:-start}" in
  start) start ;;
  stop) stop ;;
  reset) stop; rm -rf "$RUN" ;;
  *) echo "usage: $0 start|stop|reset" >&2; exit 2 ;;
esac
