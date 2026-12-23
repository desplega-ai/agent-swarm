#!/bin/bash
# Installs PostgreSQL 18 with pgvector and the client tools from the PGDG apt repository,
# starts a server for one CI job, and prints the bin directory for GITHUB_PATH.
#
# Why not the container of start-ci-postgres.sh: a job that needs pg_dump 18 runs this apt
# install anyway. The server adds 8 MB to it, the image is 150 MB and was ready 12 s later.
#
# Usage: bash scripts/start-ci-postgres-apt.sh >> "$GITHUB_PATH"
# The server listens on 127.0.0.1:5432 with user and password "postgres". Not as root.
set -euo pipefail

# No default cluster: the one below has the settings and the password of the container.
sudo install -d /etc/postgresql-common
echo "create_main_cluster = false" | sudo tee /etc/postgresql-common/createcluster.conf >/dev/null
BIN="$(bash "$(dirname "$0")/install-postgres-client.sh" 18 postgresql-18 postgresql-18-pgvector)"

# The container sorts text by en_US.
locale -a | grep -qix "en_US.utf-\?8" || sudo locale-gen en_US.UTF-8 >&2
DATA="$(mktemp -d)"
"$BIN/initdb" --pgdata "$DATA" --username postgres --pwfile <(echo postgres) --auth scram-sha-256 \
  --locale en_US.UTF-8 --no-sync >&2
# The same settings as start-ci-postgres.sh, which says why.
"$BIN/pg_ctl" --pgdata "$DATA" --log "$DATA/server.log" --wait --options \
  "-h 127.0.0.1 -p 5432 -k $DATA -c max_connections=500 -c fsync=off -c synchronous_commit=off -c full_page_writes=off" start >&2
echo "$BIN"
