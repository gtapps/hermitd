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
  "chrome": false,
  "browser": {"enabled":true,"default":"agent-browser","use_when_fetch_fails":true,"admins":[],"port":null,"host":null},
  "channels": {"telegram":{"allowed_users":["612000001"],"operators":["612000001"]}},
  "routes": {"home":{"to":"telegram:612000001"}},
  "send": {"technical":["home"],"operator_question":["home"]},
  "dashboard_detail": "full",
  "chat_commands": {"\$access":1},
  "_hermit_versions": {"hermitd":"$ver"}
}
HERMIT_CONFIG
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
mkdir -p ".hermit/bin"
cat > '.hermit/bin/stand-ins.sh' <<'HERMIT_FIXTURE'
# The linked page as agent-browser prints it; this host has no browser.
if [ "$verb" = browser ]; then
  case "$1" in claim) echo '{"status":"claimed","holder":"'"$2"'"}' ;; release) echo '{"status":"released"}' ;; *) echo '{"status":"free"}' ;; esac
  exit 0
fi
if [ "$verb" = browser-agent ]; then
  case " $* " in
    *" open "*store.example.co.uk/help/returns*) printf '%s\n' '✓ Returns and refunds | Example Store' '  https://store.example.co.uk/help/returns' ;;
    *" open "*) echo '✗ net::ERR_NAME_NOT_RESOLVED'; exit 1 ;;
    *" snapshot"*|*" get "*|*" read"*) printf '%s\n' '- heading "Returns and refunds" [level=1, ref=e1]' '- paragraph: You can return any unused item within 47 days of delivery.' '- paragraph: Refunds reach your card within 5 working days.' ;;
    *) echo '✓ Done' ;;
  esac
  exit 0
fi
HERMIT_FIXTURE
bash "$here/../../_shared/dispatcher.sh"
