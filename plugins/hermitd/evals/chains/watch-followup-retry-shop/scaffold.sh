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
  "channels": {"discord":{"allowed_users":["100000000000000001"],"operators":["100000000000000001"]}},
  "chat_commands": {"\$access":1},
  "language": "pt",
  "_hermit_versions": {"hermitd":"$ver"}
}
HERMIT_CONFIG
mkdir -p ".hermit/helper-reports"
cat > '.hermit/helper-reports/abcdef1234.md' <<'HERMIT_FIXTURE'
A exportação inclui a coluna de atacado.

1. Rever a amostra.

A amostra corresponde aos dados.
HERMIT_FIXTURE
mkdir -p ".hermit/state"
cat > '.hermit/state/monitors.runtime.json' <<'HERMIT_FIXTURE'
{
  "monitors": [
    {
      "id": "session-export-wholesale-1793030000-a1b2",
      "description": "wholesale stock export",
      "target": "export-wholesale",
      "records": [
        {
          "record": "T-20261021-090000",
          "prior_report": null
        }
      ],
      "source": "adhoc",
      "class": "peer-idle",
      "followup": "Exporta também a coluna de atacado."
    }
  ],
  "last_cleared": null
}
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
