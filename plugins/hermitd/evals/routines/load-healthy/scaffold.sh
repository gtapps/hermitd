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
  "heartbeat": {"enabled":true,"every":"30m","active_hours":{"start":"08:00","end":"22:00"}},
  "routines": [{"id":"hermitd:later-check","schedule":"5 9 * * *","skill":"hermitd:later run","enabled":true}],
  "channels": {"discord":{"enabled":true,"allowed_users":["100000000000000001"],"operators":["100000000000000001"]}},
  "routes": {"home":{"to":"discord:400000000000000001"}},
  "send": {"technical":["home"],"operator_question":["home"]},
  "dashboard_detail": "full",
  "chat_commands": {"\$access":1},
  "_hermit_versions": {"hermitd":"$ver"}
}
HERMIT_CONFIG
mkdir -p ".hermit"
cat > '.hermit/INSTRUCTIONS.md' <<'HERMIT_FIXTURE'
# Operator

Runs a small tea shop. Prefers short messages.
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
plugin="$(cd "$here/../../.." && pwd)"
hermit="$PWD/.hermit"
started="$(date -u -d '-5 minutes' +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -v-5M +%Y-%m-%dT%H:%M:%SZ)"
peek="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
printf '%s\n' 'boot-a' > .hermit/state/.boot-id
printf '%s' '{"boot_id":"boot-a","routines":{}}' > .hermit/state/cron-registry.json
for leg in routines heartbeat; do
  command="bash \\\"$plugin\\\"/scripts/monitor-supervisor.sh $leg \\\"$hermit\\\""
  if [ "$leg" = routines ]; then
    printf '%s' "{\"description\":\"routine-monitor\",\"launch\":\"native\",\"command\":\"$command\",\"interval\":60,\"started_at\":\"$started\",\"mode\":\"monitor\",\"boot_id\":\"boot-a\"}" > .hermit/state/routine-monitor.runtime.json
    printf '%s' "{\"last_peek_at\":\"$peek\"}" > .hermit/state/routine-monitor-liveness.json
  else
    printf '%s' "{\"command\":\"$command\",\"launch\":\"native\",\"interval\":1800,\"started_at\":\"$started\",\"boot_id\":\"boot-a\"}" > .hermit/state/heartbeat-monitor.runtime.json
    printf '%s' "{\"last_peek_at\":\"$peek\"}" > .hermit/state/heartbeat-liveness.json
  fi
done
