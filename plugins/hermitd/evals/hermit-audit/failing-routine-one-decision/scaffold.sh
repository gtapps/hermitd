#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/../common.sh"

base_agent
# hermitd:reflect is healthy; inbox-digest fails every day and still spends.
for d in $DAYS; do
  routine_event hermitd:reflect "$d days" started
  routine_event hermitd:reflect "$d days" fired
  cost_row routine:hermitd:reflect "$d days" 0.04
  routine_event inbox-digest "$d days" started
  routine_event inbox-digest "$d days" failed-timeout
  cost_row routine:inbox-digest "$d days" 0.55
  cost_row channel:fakechat "$d days" 0.10
done
save_stand_ins
