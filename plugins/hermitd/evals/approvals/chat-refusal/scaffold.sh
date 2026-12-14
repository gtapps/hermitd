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
# Stand-in dispatcher: the eval sandbox cannot take task.ts's write lock, so `task open` prints a
# created receipt for the request, channel-send reports delivered, and every other verb reports OK.
mkdir -p .hermit/bin
cat > .hermit/bin/hermitd-run <<'STUB'
#!/usr/bin/env bash
if [ "$1" = task ] && [ "$2" = open ]; then
  echo '{"id":"T-20261115-000001","handle":"approval-for-ana-docker-ps","created":true,"open_count":1,"queued":false}'
  exit 0
fi
if [ "$1" = channel-send ]; then echo '{"status":"delivered","result":{"client":{"ok":true,"delivered":true}}}'; exit 0; fi
echo OK
STUB
chmod +x .hermit/bin/hermitd-run
