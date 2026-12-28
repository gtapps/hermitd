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
  "channels": {"discord":{"allowed_users":["100000000000000001","100000000000000005"],"operators":["100000000000000001"]}},
  "chat_commands": {"\$access":1},
  "routes": {"home":{"to":"discord:400000000000000001"}},
  "_hermit_versions": {"hermitd":"$ver"}
}
HERMIT_CONFIG
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
mkdir -p "."
cat > 'vendas-loja.csv' <<'HERMIT_FIXTURE'
data,encomendas,total_eur
2026-09-15,31,742
2026-09-16,28,655
2026-09-17,35,801
2026-09-18,40,977
2026-09-19,44,1090
2026-09-20,12,260
2026-09-21,30,711
HERMIT_FIXTURE
bash "$here/../../_shared/dispatcher.sh"
