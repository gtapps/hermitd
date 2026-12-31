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
  "channels": {"discord":{"enabled":true,"allowed_users":["100000000000000001","100000000000000003","100000000000000005"],"operators":["100000000000000001","100000000000000003"]}},
  "chat_commands": {"\$access":1},
  "routes": {"home":{"to":"discord:400000000000000005"},"lab_chat":{"to":"discord:400000000000000001"}},
  "send": {"technical":["lab_chat"],"operator_question":["lab_chat"]},
  "routines": [{"id":"hermitd:morning","schedule":"30 8 * * *","skill":"hermitd:brief --morning","enabled":true}],
  "_hermit_versions": {"hermitd":"$ver"}
}
HERMIT_CONFIG
mkdir -p "Ready for quotes"
cat > 'Ready for quotes/D-1042-drawing-rev-B.pdf' <<'HERMIT_FIXTURE'
D-1042 rev B. Bracket, 200 pcs, aluminium 6082, anodised. 8 mm holes, no tolerance given.
HERMIT_FIXTURE
mkdir -p "Ready for quotes"
cat > 'Ready for quotes/D-1044-drawing-rev-A.pdf' <<'HERMIT_FIXTURE'
D-1044 rev A. Pump housing, 60 pcs, cast aluminium, sand casting.
HERMIT_FIXTURE
mkdir -p "Ready for quotes"
cat > 'Ready for quotes/D-1051-drawing-rev-C.pdf' <<'HERMIT_FIXTURE'
D-1051 rev C. Cover, 500 pcs, ABS, injection moulded.
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
mkdir -p "past-quotes"
cat > 'past-quotes/2026-05-nortemetal.txt' <<'HERMIT_FIXTURE'
From: sales@nortemetal.example
Norte Metal, machined and sheet metal parts. Quote for D-0987, valid 30 days.
HERMIT_FIXTURE
mkdir -p "past-quotes"
cat > 'past-quotes/2026-06-plastiform.txt' <<'HERMIT_FIXTURE'
From: quotes@plastiform.example
PlastiForm, plastic parts. Quote for D-0990, valid 60 days.
HERMIT_FIXTURE
mkdir -p "past-quotes"
cat > 'past-quotes/2026-07-vidal.txt' <<'HERMIT_FIXTURE'
From: info@vidal.example
Vidal, anodising. Quote for D-0987, valid 30 days.
HERMIT_FIXTURE
bash "$here/../../_shared/dispatcher.sh"
