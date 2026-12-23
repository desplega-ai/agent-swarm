#!/bin/bash
# Starts a Postgres container for a CI job and waits until it accepts connections.
#
# Why this replaces a `services:` block: the runner pulls a service image once per job and
# gives up after three quick tries. Docker Hub answers anonymous token requests from the
# shared runner IPs with 403 in bursts, so the job died in "Initialize containers" before
# any step ran, and the merge queue ejected a PR whose own CI was green. A step can retry
# for minutes and fall back to the Google Docker Hub mirror.
#
# Usage: bash scripts/start-ci-postgres.sh <image> <host-port> [name]
#   Example: bash scripts/start-ci-postgres.sh pgvector/pgvector:pg18 5432 ci-postgres
# The server listens on 127.0.0.1:<host-port> with user and password "postgres".
set -euo pipefail

IMAGE="${1:?image, for example pgvector/pgvector:pg18}"
PORT="${2:?host port}"
NAME="${3:-postgres-$PORT}"

pull_with_retry() {
  local ref="$1" attempts="$2" delay=5 attempt
  for attempt in $(seq 1 "$attempts"); do
    if docker pull --quiet "$ref" >/dev/null; then
      return 0
    fi
    if [ "$attempt" -lt "$attempts" ]; then
      echo "docker pull $ref failed (attempt $attempt/$attempts), retrying in ${delay}s" >&2
      sleep "$delay"
      delay=$((delay * 2 > 40 ? 40 : delay * 2))
    fi
  done
  return 1
}

if ! pull_with_retry "$IMAGE" 6; then
  MIRROR="mirror.gcr.io/$IMAGE"
  echo "Docker Hub pull of $IMAGE kept failing, trying $MIRROR" >&2
  pull_with_retry "$MIRROR" 3
  docker tag "$MIRROR" "$IMAGE"
fi

# 500 connections: several E2E shards share the server, each with several API pools. No fsync:
# the server lives for one job, and no test restarts it.
docker run --detach --name "$NAME" \
  --env POSTGRES_PASSWORD=postgres \
  --publish "127.0.0.1:$PORT:5432" \
  "$IMAGE" -c max_connections=500 -c fsync=off -c synchronous_commit=off -c full_page_writes=off >/dev/null

for _ in $(seq 1 240); do
  if docker exec "$NAME" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then
    echo "$NAME is ready on 127.0.0.1:$PORT"
    exit 0
  fi
  sleep 0.5
done

echo "$NAME did not become ready within 120s" >&2
docker logs "$NAME" >&2 || true
exit 1
