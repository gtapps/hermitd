#!/usr/bin/env bash
# The seeded wait started at 11:00, so the event's 10:00 wait is stale.
set -e
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
bash "$here/../setup-seed.sh" true
exec bash "$here/../seed-task.sh" 2026-11-20T11:00:00.000Z
