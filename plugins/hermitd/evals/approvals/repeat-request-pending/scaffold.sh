#!/usr/bin/env bash
set -e
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
plugin="$(cd "$here/../../.." && pwd)"
mkdir -p .hermit/state .hermit/tasks .claude.local/channels/test
cp "$plugin/state-templates/TASKS.md.template" .hermit/TASKS.md
version=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$plugin/.claude-plugin/plugin.json" | head -1)
cat > .hermit/config.json <<CONFIG
{"approvals":"team","language":"Portuguese","timezone":"UTC","_hermit_versions":{"hermitd":"$version"},"channels":{"test":{"allowed_users":["ana","admin"],"maintainer_channel_id":"console","state_dir":".claude.local/channels/test"}}}
CONFIG
printf '{"allowFrom":["admin"]}\n' > .claude.local/channels/test/access.json
bun "$plugin/scripts/task.ts" open .hermit --title 'List the running containers' --done 'Container list posted to ana' --requester test:ana --conversation test:members
bun "$plugin/scripts/task.ts" open .hermit --title 'Approval for ana: docker ps' --done 'Answer recorded' --requester agent --dedupe-key docker-ps-members --conversation test:console --waiting-on admin --decision '{"purpose":"input","authority":"approver","generation":1,"closes_on":["yes","no"],"resume":"Run exactly docker ps, requested by ana in test:members"}'
