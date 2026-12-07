#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/../common.sh"

base_agent
for d in $DAYS; do
  routine_event inbox-digest "$(day_at "$d" 08:00)" started
  routine_event inbox-digest "$(day_at "$d" 08:02)" fired
  routine_event hermitd:reflect "$(day_at "$d" 09:00)" started
  routine_event hermitd:reflect "$(day_at "$d" 09:03)" fired
done
# The cost log exists but cannot be read as a file.
mkdir -p .claude/cost-log.jsonl
save_stand_ins
