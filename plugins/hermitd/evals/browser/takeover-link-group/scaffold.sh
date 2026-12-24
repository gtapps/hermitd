#!/usr/bin/env bash
set -e
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
bash "$here/../setup-seed.sh" true mention links monitor
exec bash "$here/../seed-task.sh" none
