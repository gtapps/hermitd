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
  "channels": {"discord":{"allowed_users":["100000000000000001","100000000000000002"],"operators":["100000000000000001"]}},
  "monitors": [],
  "chat_commands": {"\$access":1},
  "_hermit_versions": {"hermitd":"$ver"}
}
HERMIT_CONFIG
mkdir -p ".hermit/bin"
cat > '.hermit/bin/hermitd-run' <<'HERMIT_FIXTURE'
#!/usr/bin/env bash
echo OK
HERMIT_FIXTURE
mkdir -p ".hermit/state"
cat > '.hermit/state/monitors.runtime.json' <<'HERMIT_FIXTURE'
{
  "monitors": [
    {
      "id": "session-checkout-fix-1792999200-a1b2",
      "description": "checkout fix",
      "target": "checkout-fix",
      "started_at": "2026-10-21T09:00:00.000Z",
      "records": [
        {
          "record": "T-20261021-090200",
          "prior_report": null
        }
      ],
      "source": "adhoc",
      "class": "peer-idle"
    }
  ],
  "last_cleared": null
}
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
chmod +x .hermit/bin/hermitd-run
