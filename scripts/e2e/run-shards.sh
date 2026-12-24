#!/bin/bash
# Runs several E2E shards side by side on one machine and waits for all of them. Each shard
# boots its own APIs, databases and mocks on its own ports; one shard alone keeps a 4-vCPU
# runner about 30% busy. Output is live, every line prefixed with its shard.
#
# Usage: bash scripts/e2e/run-shards.sh <total> "<shard> <shard> ..." <result-prefix> [run.ts flags]
#   Example: bash scripts/e2e/run-shards.sh 24 "1 7 13 19" e2e-shard --coverage
# Writes <result-prefix>-<shard>.json and e2e-summary-<shard>.md per shard.
set -euo pipefail

total="${1:?total number of shards}"
read -ra shards <<<"${2:?shards to run here}"
prefix="${3:?result file prefix}"
shift 3

# Busy and total CPU ticks since boot. Linux only.
cpu() { [ ! -r /proc/stat ] || awk '/^cpu /{print $2+$3+$4+$6+$7+$8+$9, $2+$3+$4+$5+$6+$7+$8+$9}' /proc/stat; }
before="$(cpu)"

pids=()
for shard in "${shards[@]}"; do
  bun run e2e --shard "$shard/$total" --json "$prefix-$shard.json" \
    --summary-md "e2e-summary-$shard.md" "$@" 2>&1 | sed -u "s|^|[$shard/$total] |" &
  pids+=($!)
done

failed=0
for i in "${!pids[@]}"; do
  wait "${pids[$i]}" || { failed=1; echo "::error::E2E shard ${shards[$i]}/$total failed"; }
done
# How full the machine was: more shards fit on a runner that is far from 100%.
[ -z "$before" ] || echo "$before $(cpu)" |
  awk -v s="$SECONDS" -v n="${#shards[@]}" '{printf "CPU %.0f%% busy over %d s with %d shards\n", 100*($3-$1)/($4-$2), s, n}'
exit "$failed"
