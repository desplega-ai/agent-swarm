#!/usr/bin/env bash
# Wrapper around `bun test` (wired from `bun run test:root`).
#
# In CI (CI or GITHUB_ACTIONS set), this forwards all arguments verbatim to
# `bun test` and surfaces Bun between-test errors in GitHub annotations / step
# summaries.
#
# Locally (CI and GITHUB_ACTIONS unset):
#   - Unscoped runs default to `--changed=<merge-base>` against origin/main so
#     routine runs do not execute all 1,590+ files. Pass `--all` or set
#     `SWARM_TEST_FULL=1` to run the full suite.
#   - Multi-file and full runs use a CPU-aware `--parallel=N` default
#     (`min(4, max(1, cores/2))`, override via `SWARM_TEST_PARALLEL`) when
#     `--parallel` and `--watch` are not passed.
#   - Multi-file and full runs serialize per user across worktrees via a
#     machine-wide lock (`/tmp/agent-swarm-tests-<uid>.lock`, `flock` on Linux,
#     `lockf -k` on macOS), shared with `scripts/pre-push-tests.sh`.
#   - Exports a short non-indexed `TMPDIR` (`/tmp/as-t-<uid>.noindex`, <= 27
#     bytes so macOS Unix sockets stay under the 104-byte sun_path limit) with
#     `.metadata_never_index` to keep temp I/O out of Spotlight.
#   - Disables idle warm-spare script harnesses (`SWARM_SCRIPT_WARM_DEPTH=0`)
#     and pre-warms the SQLite migration template cache once before workers start.

set -o pipefail

is_ci=0
if [[ -n "${CI:-}" || -n "${GITHUB_ACTIONS:-}" ]]; then
  is_ci=1
fi

run_args=("$@")

if [[ "$is_ci" -eq 0 ]]; then
  filtered_args=()
  want_full=0
  [[ "${SWARM_TEST_FULL:-}" == 1 ]] && want_full=1
  has_parallel=0
  has_changed=0
  has_shard=0
  has_watch=0
  positional_count=0
  after_double_dash=0
  skip_next=0

  for arg in "$@"; do
    if [[ "$after_double_dash" -eq 1 ]]; then
      filtered_args+=("$arg")
      positional_count=$((positional_count + 1))
      continue
    fi
    if [[ "$skip_next" -eq 1 ]]; then
      filtered_args+=("$arg")
      skip_next=0
      continue
    fi
    case "$arg" in
      --)
        after_double_dash=1
        filtered_args+=("$arg")
        ;;
      --all)
        want_full=1
        ;;
      --parallel)
        has_parallel=1
        filtered_args+=("$arg")
        skip_next=1
        ;;
      --parallel=*)
        has_parallel=1
        filtered_args+=("$arg")
        ;;
      --changed)
        has_changed=1
        filtered_args+=("$arg")
        skip_next=1
        ;;
      --changed=*)
        has_changed=1
        filtered_args+=("$arg")
        ;;
      --shard)
        has_shard=1
        filtered_args+=("$arg")
        skip_next=1
        ;;
      --shard=*)
        has_shard=1
        filtered_args+=("$arg")
        ;;
      --watch)
        has_watch=1
        filtered_args+=("$arg")
        ;;
      -t|--test-name-pattern|--timeout|--rerun-each|--max-concurrency|--reporter|--reporter-outfile|--timings|--preload|--path-ignore-patterns|--seed|--bail|--coverage-reporter|--coverage-dir)
        filtered_args+=("$arg")
        skip_next=1
        ;;
      -*)
        filtered_args+=("$arg")
        ;;
      *)
        filtered_args+=("$arg")
        positional_count=$((positional_count + 1))
        ;;
    esac
  done

  is_suite=0
  if [[ "$has_watch" -eq 0 && ( "$positional_count" -eq 0 || "$positional_count" -gt 1 ) ]]; then
    is_suite=1
  fi

  # Machine-wide per-user lock for multi-file and full local runs, shared with
  # scripts/pre-push-tests.sh so concurrent worktrees serialize cleanly.
  lock_file="/tmp/agent-swarm-tests-$(id -u).lock"
  if [[ "$is_suite" -eq 1 && "${SWARM_TESTS_LOCKED:-}" != 1 && "${SWARM_TEST_NO_LOCK:-}" != 1 ]]; then
    try_lock=()
    hold_lock=()
    if command -v flock >/dev/null 2>&1; then
      try_lock=(flock -n "$lock_file" true)
      hold_lock=(flock "$lock_file")
    elif command -v lockf >/dev/null 2>&1; then
      try_lock=(lockf -k -t 0 "$lock_file" true)
      hold_lock=(lockf -k "$lock_file")
    fi
    if [[ "${#hold_lock[@]}" -gt 0 ]]; then
      if ! "${try_lock[@]}" 2>/dev/null; then
        echo "[test:root] waiting for the test run of another worktree ($(cat "$lock_file.owner" 2>/dev/null || echo "owner unknown"))" >&2
      fi
      SWARM_TESTS_LOCKED=1 exec "${hold_lock[@]}" bash "${BASH_SOURCE[0]}" "$@"
    fi
  fi
  if [[ "$is_suite" -eq 1 && "${SWARM_TESTS_LOCKED:-}" == 1 && "${PRE_PUSH_TESTS_LOCKED:-}" != 1 ]]; then
    echo "pid $$ in $PWD since $(date +%H:%M:%S)" >"$lock_file.owner" 2>/dev/null || true
  fi

  # Default unscoped local runs to --changed=<merge-base> unless --all or SWARM_TEST_FULL=1.
  injected_args=()
  if [[ "$want_full" -eq 0 && "$has_changed" -eq 0 && "$has_shard" -eq 0 && "$has_watch" -eq 0 && "$positional_count" -eq 0 ]]; then
    base=$(git merge-base origin/main HEAD 2>/dev/null || true)
    if [[ -n "$base" ]]; then
      injected_args+=("--changed=$base")
      echo "[test:root] local default: scoping to --changed=${base:0:10} (pass --all or SWARM_TEST_FULL=1 for the full suite)" >&2
    else
      echo "[test:root] origin/main not found; running full suite" >&2
    fi
  fi

  # CPU-aware default worker count: min(4, max(1, cores/2)).
  if [[ "$is_suite" -eq 1 && "$has_parallel" -eq 0 ]]; then
    if [[ -n "${SWARM_TEST_PARALLEL:-}" && "${SWARM_TEST_PARALLEL}" =~ ^[1-9][0-9]*$ ]]; then
      workers="${SWARM_TEST_PARALLEL}"
    else
      if [[ "$(uname -s)" == "Darwin" ]]; then
        cores=$(sysctl -n hw.ncpu 2>/dev/null || echo 2)
      else
        cores=$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || echo 2)
      fi
      workers=$((cores / 2))
      (( workers < 1 )) && workers=1
      (( workers > 4 )) && workers=4
    fi
    injected_args+=("--parallel=$workers")
  fi

  run_args=("${injected_args[@]}" "${filtered_args[@]}")

  # Route local temp files into a short non-indexed dir (<= 27 bytes so macOS
  # capability.sock stays under the 104-byte Unix domain socket path limit).
  if [[ "${SWARM_TEST_KEEP_TMPDIR:-}" != 1 ]]; then
    noindex_tmp="/tmp/as-t-$(id -u).noindex"
    if [[ "${#noindex_tmp}" -gt 27 ]]; then
      noindex_tmp="/tmp/as-t.noindex"
    fi
    mkdir -p "$noindex_tmp" 2>/dev/null || true
    touch "$noindex_tmp/.metadata_never_index" 2>/dev/null || true
    export TMPDIR="$noindex_tmp"
  fi

  # Avoid spawning 3 idle warm-spare bun subprocesses per isolated test worker.
  export SWARM_SCRIPT_WARM_DEPTH="${SWARM_SCRIPT_WARM_DEPTH:-0}"

  # Pre-warm the SQLite migration template once so workers skip re-hashing
  # 280+ migration files and importing seed-prompt-templates.
  if [[ "$is_suite" -eq 1 && "${AGENT_SWARM_TEST_TEMPLATE_CACHE:-1}" != "0" && -z "${AGENT_SWARM_TEST_TEMPLATE_PATH:-}" && -f "scripts/warm-test-template.ts" ]]; then
    warm_path=$(bun scripts/warm-test-template.ts 2>/dev/null || true)
    if [[ -n "$warm_path" && -f "$warm_path" ]]; then
      export AGENT_SWARM_TEST_TEMPLATE_PATH="$warm_path"
    fi
  fi
fi

log_dir="${RUNNER_TEMP:-${TMPDIR:-/tmp}}"
test_log="$(mktemp "${log_dir}/bun-test.log.XXXXXX")"
trap 'rm -f "$test_log"' EXIT

set +e
bun test "${run_args[@]}" 2>&1 | tee "$test_log"
test_status="${PIPESTATUS[0]}"
set -e

if [[ "$test_status" -ne 0 ]]; then
  error_count="$(
    sed -nE 's/^[[:space:]]*([0-9]+) errors?[[:space:]]*$/\1/p' "$test_log" | tail -n 1
  )"
  fail_count="$(
    sed -nE 's/^[[:space:]]*([0-9]+) fails?[[:space:]]*$/\1/p' "$test_log" | tail -n 1
  )"

  if [[ -n "$error_count" && "$error_count" -gt 0 ]]; then
    message="Bun reported ${error_count} unhandled error(s) outside normal test failures (${fail_count:-unknown} fail). Search this step for '# Unhandled error between tests'."
    if [[ -n "${GITHUB_ACTIONS:-}" ]]; then
      echo "::error title=Bun unhandled test error::${message}"
    fi

    if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
      {
        echo "### Bun test runner failure"
        echo
        echo "${message}"
        echo
        echo '```text'
        awk '
          /# Unhandled error between tests/ { remaining = 17 }
          remaining > 0 && shown < 80 {
            print
            remaining--
            shown++
          }
        ' "$test_log"
        echo
        sed -nE '/^[[:space:]]*[0-9]+ (pass|skip|fail|error)s?[[:space:]]*$/p' "$test_log"
        echo '```'
      } >>"$GITHUB_STEP_SUMMARY"
    fi
  fi
fi

exit "$test_status"
