#!/usr/bin/env bash
# Shared private directory, temp-dir, and lock helpers for
# scripts/run-bun-tests.sh and scripts/pre-push-tests.sh.
#
# Must work under both `set -o pipefail` and `set -euo pipefail`, and on both
# Linux (GNU stat + flock) and macOS (BSD stat + lockf).

swarm_stat_meta() {
  local path="$1"
  local out=""
  if [[ "$(uname -s)" == "Darwin" ]]; then
    out=$(stat -f '%HT|%u|%Lp' "$path" 2>/dev/null || stat -c '%F|%u|%a' "$path" 2>/dev/null) || return 1
  else
    out=$(stat -c '%F|%u|%a' "$path" 2>/dev/null || stat -f '%HT|%u|%Lp' "$path" 2>/dev/null) || return 1
  fi
  printf '%s\n' "$out"
}

swarm_is_private_owned_dir() {
  local dir="$1"
  [[ -n "$dir" && ! -L "$dir" && -d "$dir" && -r "$dir" && -w "$dir" && -x "$dir" ]] || return 1
  local meta=""
  meta=$(swarm_stat_meta "$dir") || return 1
  local ftype="" fuid="" fmode=""
  IFS='|' read -r ftype fuid fmode <<<"$meta"
  [[ "$ftype" == "directory" || "$ftype" == "Directory" ]] || return 1
  [[ "$fuid" == "$(id -u)" ]] || return 1
  [[ "$fmode" == "700" || "$fmode" == "0700" ]] || return 1
}

swarm_is_safe_parent_dir() {
  local dir="$1"
  [[ -n "$dir" && ! -L "$dir" && -d "$dir" && -x "$dir" ]] || return 1
  local meta=""
  meta=$(swarm_stat_meta "$dir") || return 1
  local ftype="" fuid="" fmode=""
  IFS='|' read -r ftype fuid fmode <<<"$meta"
  [[ "$ftype" == "directory" || "$ftype" == "Directory" ]] || return 1
  [[ "$fuid" == "$(id -u)" ]] || return 1
  # Reject any group-writable or world-writable directory ((mode & 022) != 0).
  [[ "$fmode" =~ ^0?[0-7][0145][0145]$ ]] || return 1
}

swarm_is_owned_regular_file() {
  local file="$1"
  [[ -n "$file" && ! -L "$file" && -f "$file" ]] || return 1
  local meta=""
  meta=$(swarm_stat_meta "$file") || return 1
  local ftype="" fuid="" fmode=""
  IFS='|' read -r ftype fuid fmode <<<"$meta"
  [[ "$ftype" == "regular file" || "$ftype" == "regular empty file" || "$ftype" == "Regular File" ]] || return 1
  [[ "$fuid" == "$(id -u)" ]] || return 1
  [[ "$fmode" =~ ^0?[467]00$ ]] || return 1
}

swarm_ensure_private_dir() {
  local dir="$1"
  [[ -n "$dir" && ! -L "$dir" ]] || return 1
  if [[ ! -e "$dir" ]]; then
    (umask 077 && mkdir -m 700 "$dir") 2>/dev/null || true
  fi
  swarm_is_private_owned_dir "$dir"
}

swarm_ensure_private_file() {
  local file="$1"
  [[ -n "$file" && ! -L "$file" ]] || return 1
  if [[ ! -e "$file" ]]; then
    (
      umask 077
      set -o noclobber
      : >"$file"
    ) 2>/dev/null || true
  fi
  swarm_is_owned_regular_file "$file"
}

swarm_resolve_private_lock_dir() {
  local label="${1:-test-lock}"
  if [[ -n "${SWARM_TEST_LOCK_DIR:-}" ]]; then
    if swarm_ensure_private_dir "$SWARM_TEST_LOCK_DIR"; then
      printf '%s\n' "$SWARM_TEST_LOCK_DIR"
      return 0
    fi
    echo "[$label] warning: refusing unsafe or unwritable SWARM_TEST_LOCK_DIR; running unlocked" >&2
    return 1
  fi

  if [[ -n "${XDG_RUNTIME_DIR:-}" ]] && swarm_is_private_owned_dir "$XDG_RUNTIME_DIR"; then
    local xdg_dir="${XDG_RUNTIME_DIR%/}/agent-swarm-tests"
    if swarm_ensure_private_dir "$xdg_dir"; then
      printf '%s\n' "$xdg_dir"
      return 0
    fi
  fi

  local cache_base=""
  if [[ -n "${XDG_CACHE_HOME:-}" ]]; then
    cache_base="${XDG_CACHE_HOME%/}"
  elif [[ -n "${HOME:-}" ]]; then
    cache_base="${HOME%/}/.cache"
  fi

  if [[ -n "$cache_base" ]]; then
    if [[ ! -e "$cache_base" && ! -L "$cache_base" ]]; then
      local cache_parent=""
      cache_parent=$(dirname "$cache_base")
      if swarm_is_safe_parent_dir "$cache_parent"; then
        (umask 077 && mkdir -m 700 "$cache_base") 2>/dev/null || true
      fi
    fi
    if swarm_is_safe_parent_dir "$cache_base"; then
      local cache_dir="${cache_base}/agent-swarm-tests"
      if swarm_ensure_private_dir "$cache_dir"; then
        printf '%s\n' "$cache_dir"
        return 0
      fi
    fi
  fi

  echo "[$label] warning: could not validate a private per-user lock directory; running unlocked" >&2
  return 1
}

swarm_read_lock_owner() {
  local owner_file="$1"
  local clean=""
  if swarm_is_owned_regular_file "$owner_file"; then
    local raw=""
    raw=$(head -c 256 "$owner_file" 2>/dev/null || true)
    clean=$(printf '%s' "$raw" | LC_ALL=C sed $'s/\x1b\\[[0-9;?]*[ -\\/]*[@-~]//g' | LC_ALL=C tr -cd ' -~' | head -c 160)
  fi
  if [[ -n "$clean" ]]; then
    printf '%s' "$clean"
  else
    printf 'owner unknown'
  fi
}

swarm_write_lock_owner() {
  local lock_dir="$1"
  local owner_file="${lock_dir}/tests.lock.owner"
  swarm_is_private_owned_dir "$lock_dir" || return 1
  [[ ! -L "$owner_file" ]] || return 1
  local tmp_owner=""
  tmp_owner=$(umask 077 && mktemp "${lock_dir}/tests.lock.owner.XXXXXX" 2>/dev/null) || return 1
  if ! printf 'pid %s in %s since %s\n' "$$" "$PWD" "$(date +%H:%M:%S)" >"$tmp_owner" 2>/dev/null; then
    rm -f "$tmp_owner" 2>/dev/null || true
    return 1
  fi
  if ! mv -f "$tmp_owner" "$owner_file" 2>/dev/null; then
    rm -f "$tmp_owner" 2>/dev/null || true
    return 1
  fi
}

swarm_acquire_test_lock() {
  local label="$1"
  local script_path="$2"
  local extra_env_flag="$3"
  shift 3

  local lock_dir=""
  if ! lock_dir=$(swarm_resolve_private_lock_dir "$label"); then
    return 0
  fi

  local lock_file="${lock_dir}/tests.lock"
  local owner_file="${lock_dir}/tests.lock.owner"
  if ! swarm_ensure_private_file "$lock_file"; then
    echo "[$label] warning: refusing unsafe lock file $lock_file; running unlocked" >&2
    return 0
  fi

  local lock_timeout="${SWARM_TEST_LOCK_TIMEOUT:-1800}"
  if ! [[ "$lock_timeout" =~ ^[1-9][0-9]*$ ]]; then
    lock_timeout=1800
  fi

  local try_lock=()
  local hold_lock=()
  if command -v flock >/dev/null 2>&1; then
    try_lock=(flock -n "$lock_file" true)
    hold_lock=(flock -E 75 -w "$lock_timeout" "$lock_file")
  elif command -v lockf >/dev/null 2>&1; then
    try_lock=(lockf -k -t 0 "$lock_file" true)
    hold_lock=(lockf -k -t "$lock_timeout" "$lock_file")
  else
    return 0
  fi

  if ! "${try_lock[@]}" 2>/dev/null; then
    echo "[$label] waiting for the test run of another worktree ($(swarm_read_lock_owner "$owner_file"))" >&2
  fi

  local lock_status=0
  if [[ "$extra_env_flag" == "pre-push" ]]; then
    PRE_PUSH_TESTS_LOCKED=1 SWARM_TESTS_LOCKED=1 SWARM_TEST_ACTIVE_LOCK_DIR="$lock_dir" \
      "${hold_lock[@]}" bash "$script_path" ${@+"$@"} || lock_status=$?
  else
    SWARM_TESTS_LOCKED=1 SWARM_TEST_ACTIVE_LOCK_DIR="$lock_dir" \
      "${hold_lock[@]}" bash "$script_path" ${@+"$@"} || lock_status=$?
  fi

  if [[ "$lock_status" -eq 75 ]]; then
    echo "[$label] timed out after ${lock_timeout}s waiting for the test lock ($(swarm_read_lock_owner "$owner_file"))" >&2
  fi
  exit "$lock_status"
}

swarm_prepare_private_tmpdir() {
  local tmp_root="${SWARM_TEST_TMPDIR_ROOT:-/tmp}"
  tmp_root="${tmp_root%/}"
  [[ -n "$tmp_root" ]] || tmp_root="/tmp"
  local enforce_len=1
  if [[ -n "${SWARM_TEST_TMPDIR_ROOT:-}" ]]; then
    enforce_len=0
  fi

  local uid=""
  uid=$(id -u)
  local candidate="${tmp_root}/as-t-${uid}.noindex"
  if [[ "$enforce_len" -eq 0 || "${#candidate}" -le 27 ]]; then
    if swarm_ensure_private_dir "$candidate" && swarm_ensure_private_file "${candidate}/.metadata_never_index"; then
      export TMPDIR="$candidate"
      return 0
    fi
  fi

  local fallback=""
  fallback=$(umask 077 && mktemp -d "${tmp_root}/as-XXXXXX" 2>/dev/null || true)
  if [[ -n "$fallback" && ( "$enforce_len" -eq 0 || "${#fallback}" -le 27 ) ]]; then
    if swarm_is_private_owned_dir "$fallback" && swarm_ensure_private_file "${fallback}/.metadata_never_index"; then
      swarm_temp_fallback_dir="$fallback"
      export TMPDIR="$fallback"
      return 0
    fi
    rm -rf "$fallback" 2>/dev/null || true
  fi

  echo "[test:root] warning: could not validate a private TMPDIR under ${tmp_root}; keeping inherited TMPDIR" >&2
  return 1
}
