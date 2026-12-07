#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/../common.sh"

base_agent
for d in 1 2 3 4 5 6 7 8 9 10 11 12; do
  for r in hermitd:reflect inbox-digest; do
    routine_event "$r" "$d days" started
    routine_event "$r" "$d days" fired
  done
done
# The cost log exists but cannot be read as a file.
mkdir -p .claude/cost-log.jsonl
save_stand_ins
