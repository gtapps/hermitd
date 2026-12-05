#!/usr/bin/env bash
set -e
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
bash "$here/../setup-seed.sh" true mention
exec bash "$here/../seed-task.sh" 2026-11-20T10:00:00.000Z
