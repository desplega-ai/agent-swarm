#!/bin/bash
# Puts the files of downloaded shard artifacts into one directory, the newest attempt last.
#
# Why this exists: a re-run sees the artifacts of every attempt. With one name for all attempts,
# actions/download-artifact picks the one with the highest id, and ids do not grow with time: a
# re-run merged the results of the old attempt. So the uploads end their name with -attempt-<n>.
# A re-run of the failed jobs only still finds the other shards in the older attempts.
#
# Usage: bash scripts/ci-newest-attempt.sh <download directory>...
set -euo pipefail
shopt -s nullglob

for dir in "$@"; do
  artifacts=("$dir"/*-attempt-*/)
  [ "${#artifacts[@]}" -gt 0 ] || continue
  printf '%s\n' "${artifacts[@]}" | sort -V | while read -r artifact; do
    cp -r "$artifact." "$dir/"
    rm -r "$artifact"
  done
done
