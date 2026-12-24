#!/usr/bin/env bash
set -e
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
bash "$here/../setup-seed.sh" true address monitor
bash "$here/../seed-task.sh" 2026-11-20T09:55:00.000Z
sed -i '/^conversation: /d; s/^requester: .*/requester: operator/; s/^waiting_on: .*/waiting_on: admin\nwaiting_label: admin@example.test/' .hermit/tasks/T-20261120-100000.md
