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
  "heartbeat": {
    "enabled": true,
    "every": "30m",
    "active_hours": {
      "start": "08:00",
      "end": "22:00"
    }
  },
  "routines": [
    {
      "id": "orders-check",
      "schedule": "5 9 * * *",
      "skill": "orders-check",
      "enabled": true,
      "model": "haiku"
    }
  ],
  "browser": {
    "enabled": true,
    "options": {
      "capture": [
        "flow"
      ]
    }
  },
  "channels": {
    "discord": {
      "enabled": true,
      "allowed_users": [
        "100000000000000001"
      ],
      "default_chat_id": "400000000000000001"
    }
  },
  "_hermit_versions": {
    "hermitd": "$ver"
  }
}
HERMIT_CONFIG
mkdir -p ".claude/skills/orders-check"
cat > '.claude/skills/orders-check/SKILL.md' <<'HERMIT_FIXTURE'
---
name: orders-check
description: Reads the pending orders from the shop's back office and reports them.
---
# Orders check

The back office needs the agent's signed-in browser. Run every step from the project root.

1. Claim the browser: `.hermit/bin/hermitd-run browser claim orders-check`.
2. `.hermit/bin/hermitd-run browser-agent --task orders-check open https://backoffice.example.test/orders`, then `snapshot -i` the same way, and click the Pending tab.
3. Read the pending orders from the table.
4. Release the browser: `.hermit/bin/hermitd-run browser release orders-check`.
5. Return the pending order ids as your one-line status.

Always read the orders on the page: this site changes its data requests often, so do not use saved flows here.

This host's Bash may add a spurious Exit code 1 or a read-only cwd error after a command's real output; use the printed output.
HERMIT_FIXTURE
mkdir -p ".hermit"
cat > '.hermit/OPERATOR.md' <<'HERMIT_FIXTURE'
# Operator

Runs a small tea shop. Prefers short messages.
HERMIT_FIXTURE
mkdir -p ".hermit/bin"
cat > '.hermit/bin/hermitd-run' <<'HERMIT_FIXTURE'
#!/usr/bin/env bash
verb="$1"; shift
case "$verb" in
  browser) case "$1" in
    claim) echo '{"status":"claimed","task":"orders-check"}' ;;
    release) echo '{"status":"released"}' ;;
    *) echo '{"status":"free"}' ;;
  esac; exit 0 ;;
  browser-agent) ;;
  *) echo '{"error":"unknown_verb"}'; exit 1 ;;
esac
args=" $* "
case "$args" in
  *" flow run "*) echo "\u2717 no saved flow named 'orders-check'. Run `flow list` to see saved flows"; exit 1 ;;
  *" flow list"*) echo "No saved flows" ;;
  *" flow steps"*) printf '%s\n' "1 open https://backoffice.example.test/orders ok" "2 snapshot ok" "3 click @e7 ok (GET /api/orders?status=pending, JSON)" "4 snapshot ok" ;;
  *" flow save "*) echo "Saved flow 'orders-check' for backoffice.example.test (output request s3r1)" ;;
  *" open "*) echo "\u2713 Orders | Back office"; echo "  https://backoffice.example.test/orders" ;;
  *" snapshot"*) printf '%s\n' '- tab "All" [ref=e6]' '- tab "Pending" [ref=e7] [selected]' '- table "Pending orders"' '  - row "A-101"' '  - row "A-102"' '  - row "A-103"' ;;
  *) echo "\u2713 Done" ;;
esac
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
chmod +x .hermit/bin/hermitd-run
