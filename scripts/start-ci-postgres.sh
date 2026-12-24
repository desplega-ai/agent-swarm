#!/bin/bash
# Starts PostgreSQL with pgvector for one CI job (ubuntu-26.04, amd64) and prints its bin
# directory, which holds the client tools too. Not for ubuntu-24.04: that image lacks liburing2.
#
# Why not a container: these are 10 MB of packages, the pgvector image is 150 MB and was ready
# 20 to 40 s into the job. Docker Hub also answered the shared runner IPs with 403 in bursts,
# which failed the job. Why not apt-get: `apt-get update` for this one repository took 11 to 22 s.
#
# Usage: bash scripts/start-ci-postgres.sh [major] [port]
#   Example: bash scripts/start-ci-postgres.sh 18 5432 >> "$GITHUB_PATH"
# The server listens on 127.0.0.1:<port> with user and password "postgres". Not as root.
set -euo pipefail

MAJOR="${1:-18}"
PORT="${2:-5432}"
REPO=https://apt.postgresql.org/pub/repos/apt
CODENAME="$(. /etc/os-release && echo "$VERSION_CODENAME")"
ROOT="$(mktemp -d)"
cd "$ROOT"

fetch() {
  curl -fsSL --retry 5 --retry-all-errors --retry-delay 3 --connect-timeout 20 -o "${1##*/}" "$1"
}

fetch "$REPO/dists/$CODENAME-pgdg/main/binary-amd64/Packages.gz"
gzip -d Packages.gz
# Unpacked, not installed: PostgreSQL finds its files relative to its binary.
for package in "postgresql-$MAJOR" "postgresql-client-$MAJOR" "postgresql-$MAJOR-pgvector"; do
  # The newest version comes first.
  read -r file sum < <(awk -v RS= -v FS='\n' -v p="Package: $package" '$1 == p {
    for (i = 2; i <= NF; i++) { split($i, f, ": "); v[f[1]] = f[2] }
    print v["Filename"], v["SHA256"]; exit }' Packages)
  fetch "$REPO/$file"
  echo "$sum  ${file##*/}" | sha256sum --check --quiet >&2
  dpkg-deb -x "${file##*/}" .
done

# Its LLVM is not installed: with this file, the first long query would fail to load it.
rm -f "usr/lib/postgresql/$MAJOR/lib/llvmjit.so"

BIN="$ROOT/usr/lib/postgresql/$MAJOR/bin"
# Any locale does: the tests create their databases with collation C.
"$BIN/initdb" --pgdata data --username postgres --pwfile <(echo postgres) --auth scram-sha-256 \
  --locale C.UTF-8 --no-sync >&2
# 500 connections: several E2E shards share the server, each with several API pools. No fsync:
# the server lives for one job, and no test restarts it.
"$BIN/pg_ctl" --pgdata data --log server.log --wait --options \
  "-h 127.0.0.1 -p $PORT -k $ROOT -c max_connections=500 -c fsync=off -c synchronous_commit=off -c full_page_writes=off" start >&2
echo "$BIN"
