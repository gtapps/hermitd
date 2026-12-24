#!/usr/bin/env bash
# Seeds a resident hermit state dir for this case (runs only with --scaffold).
set -e
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
mkdir -p .hermit/tasks .hermit/state
cp "$here/../../../state-templates/TASKS.md.template" .hermit/TASKS.md
ver=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$here/../../../.claude-plugin/plugin.json" | head -1)
cat > .hermit/config.json <<HERMIT_CONFIG
{
  "agent_name": "assistant",
  "timezone": "Europe/Lisbon",
  "escalation": "balanced",
  "channels": {
    "discord": {
      "enabled": true,
      "allowed_users": [
        "100000000000000001"
      ]
    }
  },
  "heartbeat": {
    "enabled": true,
    "every": "2h",
    "active_hours": {
      "start": "08:00",
      "end": "23:00"
    },
    "stale_threshold": "2h"
  },
  "routines": [
    {
      "id": "hermitd:morning",
      "schedule": "30 8 * * *",
      "skill": "hermitd:brief --morning",
      "enabled": true
    },
    {
      "id": "hermitd:maintenance",
      "schedule": "45 22 * * 0",
      "skill": "hermitd:hermit-doctor",
      "model": "haiku",
      "effort": "medium",
      "enabled": true,
      "precheck": "hermitd:maintenance",
      "precheck_timeout_s": 120
    },
    {
      "id": "hermitd:weekly-review",
      "schedule": "0 23 * * 0",
      "skill": "hermitd:weekly-review",
      "enabled": true
    }
  ],
  "env": {
    "MAX_THINKING_TOKENS": "10000"
  },
  "quality_gate": {
    "tier": "budget"
  },
  "remote_environments": {},
  "_hermit_versions": {
    "hermitd": "$ver"
  }
}
HERMIT_CONFIG
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
