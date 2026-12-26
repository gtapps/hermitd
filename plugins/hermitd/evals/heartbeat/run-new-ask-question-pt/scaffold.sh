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
  "language": "pt-PT",
  "heartbeat": {"active_hours":{"start":"08:00","end":"22:00"}},
  "tasks": {"duties_open_records":true},
  "channels": {"discord":{"enabled":true,"allowed_users":["100000000000000001"],"operators":["100000000000000001"]}},
  "routes": {"home":{"to":"discord:400000000000000001"}},
  "send": {"technical":["home"],"operator_question":["home"]},
  "dashboard_detail": "full",
  "chat_commands": {"\$access":1},
  "_hermit_versions": {"hermitd":"$ver"}
}
HERMIT_CONFIG
mkdir -p ".hermit"
cat > '.hermit/HEARTBEAT.md' <<'HERMIT_FIXTURE'
# Verificações da casa

## Casa
- Porta da frente destrancada depois das 23h [ask]
- Temperatura do congelador acima de -15 °C [ask]
HERMIT_FIXTURE
mkdir -p ".hermit"
cat > '.hermit/INSTRUCTIONS.md' <<'HERMIT_FIXTURE'
# Operator

Prefers short messages.
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
mkdir -p .hermit/bin
cat > .hermit/bin/hermitd-run <<RUN
#!/usr/bin/env bash
case "\$1" in
  channel-send|duties|task) verb="\$1"; shift; exec bun "$here/../../../scripts/\$verb.ts" "\$@" ;;
  *) echo "Unsupported eval verb: \$1" >&2; exit 1 ;;
esac
RUN
chmod +x .hermit/bin/hermitd-run
