#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/../common.sh"

base_agent
healthy_routines
# One catch-up fire of inbox-digest yesterday afternoon timed out, after the day's successful run.
routine_event inbox-digest "$(day_at 1 15:00)" started
routine_event inbox-digest "$(day_at 1 15:20)" failed-timeout
save_stand_ins
