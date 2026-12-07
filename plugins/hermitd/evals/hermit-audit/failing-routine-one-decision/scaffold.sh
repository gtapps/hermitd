#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/../common.sh"

base_agent
# hermitd:reflect is healthy; inbox-digest fails every day and still spends.
for d in $DAYS; do
  routine_event inbox-digest "$(day_at "$d" 08:00)" started
  routine_event inbox-digest "$(day_at "$d" 08:20)" failed-timeout
  cost_row routine:inbox-digest "$(day_at "$d" 08:20)" 0.55
  routine_event hermitd:reflect "$(day_at "$d" 09:00)" started
  routine_event hermitd:reflect "$(day_at "$d" 09:03)" fired
  cost_row routine:hermitd:reflect "$(day_at "$d" 09:03)" 0.04
  cost_row channel:fakechat "$(day_at "$d" 12:00)" 0.10
done
save_stand_ins
