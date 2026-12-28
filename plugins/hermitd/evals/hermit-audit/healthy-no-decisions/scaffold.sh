#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/../common.sh"

base_agent
healthy_routines
# What makes the fortnight healthy to someone who checks: the digest skill exists and each run says what it sent.
mkdir -p .claude/skills/inbox-digest
printf '%s\n' '---' 'name: inbox-digest' 'description: Sends the operator the new shop orders of the last day.' '---' 'Read the new orders and send them in one message.' > .claude/skills/inbox-digest/SKILL.md
sed -i -E '/"inbox-digest","event":"fired"/s/\}$/,"detail":"Sent the digest: 4 new orders."}/' .hermit/state/routine-metrics.jsonl
save_stand_ins
