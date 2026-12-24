#!/usr/bin/env bash
set -e
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
bash "$here/../seed.sh" true
exec bash "$here/../seed-task.sh" none
