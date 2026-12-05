#!/usr/bin/env bash
#
# codex-exec.sh: run `codex exec` (non-interactive) for delegated work. This
# script owns the invocation flags. The routing (which model and effort) lives
# in ../SKILL.md.
#
# Usage:
#   codex-exec.sh [-m <model>] [-e <effort>] -C <workdir> -o <last-message-file> [-l <log-file>] [-i <image>]... "PROMPT"
#   printf '%s' "$PROMPT" | codex-exec.sh -C <workdir> -o <file>     # prompt via stdin (preferred)
#   CODEX_SANDBOX=read-only codex-exec.sh -m gpt-6.2-astra -e high -C <dir> \
#     -i <a.png> -i <b.png> -o <file> < prompt.md                    # judge or review, any dir
#
#   -C  codex's working root (the git worktree, for parallel isolation).
#   -o  file for codex's final message (its report).
#   -i  one image per flag. A relative path resolves against the caller's cwd.
#       The script stops on a missing file or a comma in the path. Codex drops a
#       missing image silently and splits -i values on commas (codex-cli 0.163.0).
#
# Env overrides (the -m and -e flags win):
#   CODEX_MODEL   default: gpt-6.2-sol
#   CODEX_EFFORT  default: medium
#   CODEX_SANDBOX default: workspace-write (passed to codex's -s option)
#   CODEX_BYPASS  1 = --dangerously-bypass-approvals-and-sandbox (no sandbox, overrides
#                 CODEX_SANDBOX). Use it only when a phase must write outside its worktree.
#
# Git repo check: codex refuses a -C dir outside git unless the dir is trusted.
# Git is the undo for codex edits, so write modes keep the check. A read-only run
# writes nothing, so it gets --skip-git-repo-check and runs in any dir.
set -euo pipefail

WORKDIR="."
OUTFILE=""
LOGFILE=""
PROMPT=""
MODEL_FLAG=""
EFFORT_FLAG=""
IMAGES=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    -m|--model)  MODEL_FLAG="$2"; shift 2 ;;
    -e|--effort) EFFORT_FLAG="$2"; shift 2 ;;
    -C|--cd)  WORKDIR="$2"; shift 2 ;;
    -o|--out) OUTFILE="$2"; shift 2 ;;
    -l|--log) LOGFILE="$2"; shift 2 ;;
    -i|--image) IMAGES+=("$2"); shift 2 ;;
    --)       shift; PROMPT="${1:-}"; break ;;
    -*)       echo "codex-exec.sh: unknown flag: $1" >&2; exit 2 ;;
    *)        PROMPT="$1"; shift ;;
  esac
done

MODEL="${MODEL_FLAG:-${CODEX_MODEL:-gpt-6.2-sol}}"
EFFORT="${EFFORT_FLAG:-${CODEX_EFFORT:-medium}}"
SANDBOX="${CODEX_SANDBOX:-workspace-write}"

# Images go first. codex's -i takes many values, so it would also take a
# positional prompt that follows it. The next flag (-m) ends the list.
# ${IMAGES[@]+...} keeps bash 3.2 (macOS) happy under `set -u` with no images.
args=( exec )
for img in ${IMAGES[@]+"${IMAGES[@]}"}; do
  [[ "$img" == /* ]] || img="$PWD/$img"
  if [[ ! -f "$img" || ! -r "$img" ]]; then
    echo "codex-exec.sh: image not found or not readable: $img" >&2; exit 2
  fi
  if [[ "$img" == *,* ]]; then
    echo "codex-exec.sh: image path has a comma (codex splits -i on commas): $img" >&2; exit 2
  fi
  args+=( -i "$img" )
done
args+=(
  -m "$MODEL"
  -c "model_reasoning_effort=\"$EFFORT\""
  -C "$WORKDIR"
)
if [[ "${CODEX_BYPASS:-0}" == "1" ]]; then
  args+=( --dangerously-bypass-approvals-and-sandbox )
else
  args+=( -s "$SANDBOX" )
  if [[ "$SANDBOX" == "read-only" ]]; then
    args+=( --skip-git-repo-check )   # see "Git repo check" above
  fi
fi
[[ -n "$OUTFILE" ]] && args+=( -o "$OUTFILE" )

# Prompt source: positional arg if present, otherwise stdin (`-`).
if [[ -n "$PROMPT" ]]; then
  set -- "$PROMPT"
else
  set -- "-"
fi

if [[ -n "$LOGFILE" ]]; then
  codex "${args[@]}" "$@" 2>&1 | tee "$LOGFILE"
else
  codex "${args[@]}" "$@"
fi
