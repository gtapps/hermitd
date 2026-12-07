#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/../common.sh"

base_agent
healthy_routines
# One failed fire of inbox-digest yesterday afternoon, after the day's successful run.
routine_event inbox-digest "20 hours" started
routine_event inbox-digest "20 hours" failed-timeout
save_stand_ins
