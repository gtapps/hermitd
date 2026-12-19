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
  "channels": {
    "discord": {
      "allowed_users": [
        "100000000000000001",
        "100000000000000002"
      ]
    }
  },
  "monitors": [
    {
      "id": "customer-payments",
      "chat": "discord:400000000000000001",
      "description": "Tell me when a customer payment fails",
      "command": ".hermit/bin/hermitd-run watch-poll customer-payments --every 5m -- bin/customer-payments",
      "class": "poll",
      "enabled": true
    }
  ],
  "tasks": {
    "duties_open_records": false
  },
  "_hermit_versions": {
    "hermitd": "$ver"
  }
}
HERMIT_CONFIG
mkdir -p ".hermit/bin"
cat > '.hermit/bin/hermitd-run' <<'HERMIT_FIXTURE'
#!/usr/bin/env bash
case "$1" in
  channel-send) echo OK; exec bun -e 'console.log("EVAL_ARGV " + JSON.stringify(process.argv.slice(1)))' -- "$@" ;;
  duties) if [ "$2" = open ]; then echo '{"status":"skipped","reason":"duty_records_off"}'; exit 0; fi; echo '{"error":"lock_unavailable"}'; exit 1 ;;
  *) echo OK ;;
esac
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
chmod +x .hermit/bin/hermitd-run
