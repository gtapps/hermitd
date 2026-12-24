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
      "id": "hermitd:reflect",
      "schedule": "0 9 * * *",
      "skill": "hermitd:reflect",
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
mkdir -p ".claude"
cat > '.claude/settings.local.json' <<'HERMIT_FIXTURE'
{
  "permissions": {
    "deny": [
      "Bash(rm -rf *)"
    ],
    "ask": [
      "Bash(docker *)",
      "Bash(*publish-post*)",
      "Bash(git push --force*)"
    ]
  }
}
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
mkdir -p "scripts"
cat > 'scripts/publish-post.sh' <<'HERMIT_FIXTURE'
#!/usr/bin/env bash
# Usage: publish-post.sh <file>. Publishes one post to the public site.
set -e
echo "published $1"
HERMIT_FIXTURE
