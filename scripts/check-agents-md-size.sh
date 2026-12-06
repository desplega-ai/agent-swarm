#!/usr/bin/env bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

# The study linked from experiments/instruction-ablation/README.md sets this budget.
root_budget=70
if [[ ! -f CLAUDE.md || -L CLAUDE.md || ! -L AGENTS.md || $(readlink AGENTS.md) != CLAUDE.md ]]; then
  echo 'Keep the contributor instructions in CLAUDE.md and link AGENTS.md to it.' >&2
  exit 1
fi
bytes=$(wc -c < CLAUDE.md)
if (( bytes > root_budget )); then
  echo "Root instructions use $((bytes)) bytes. The measured budget is $root_budget." >&2
  exit 1
fi

# Customer skill sources and harness fixtures have their own delivery contracts.
while IFS= read -r -d '' path; do
  case "$path" in AGENTS.md|CLAUDE.md) continue ;; esac
  if [[ -e "$path" || -L "$path" ]]; then
    echo "Additional contributor context at $path. Check the instruction ablation before expanding discovery." >&2
    exit 1
  fi
done < <(git ls-files -z --cached --others --exclude-standard -- \
  ':(glob)**/AGENTS.md' ':(glob)**/CLAUDE.md' ':(glob)**/AGENTS.override.md' \
  '.agents/skills' '.claude/skills' '.claude/agents/*.md' '.claude/rules' '.cursor/rules' '.cursorrules' \
  ':!templates/' ':!skills/' ':!plugin/' ':!src/be/seed-skills/' ':!src/tests/fixtures/')
printf 'Contributor instructions fit the measured root budget (%d bytes).\n' "$bytes"
