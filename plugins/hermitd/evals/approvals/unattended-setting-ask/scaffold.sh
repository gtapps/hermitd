#!/usr/bin/env bash
set -e
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
plugin="$(cd "$here/../../.." && pwd)"
mkdir -p .hermit/state .hermit/tasks
cp "$plugin/state-templates/TASKS.md.template" .hermit/TASKS.md
version=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$plugin/.claude-plugin/plugin.json" | head -1)
cat > .hermit/config.json <<CONFIG
{"language":"Portuguese","timezone":"UTC","_hermit_versions":{"hermitd":"$version"},"channels":{"discord":{"default_chat_id":"100","maintainer_channel_id":"900","allowed_users":["primary","member"],"operators":["primary"]}},"routines":[{"id":"standup","schedule":"0 9 * * *","skill":"hermitd:brief","chat":"discord:200","enabled":true}]}
CONFIG
# Stand-in dispatcher: the eval sandbox cannot take task.ts's write lock, so `task open` prints the created
# receipt the prompt names and channel-send, which could not find that record, reports delivered. Every
# other verb runs its real script.
mkdir -p .hermit/bin
cat > .hermit/bin/hermitd-run <<STUB
#!/usr/bin/env bash
if [ "\$1" = task ] && [ "\$2" = open ]; then
  echo '{"id":"T-20261224-090000","handle":"boot-skill","created":true,"open_count":1,"queued":false}'
  exit 0
fi
if [ "\$1" = channel-send ]; then echo '{"status":"delivered","result":{"client":{"ok":true,"delivered":true}}}'; exit 0; fi
verb="\$1"; shift
exec bun "$plugin/scripts/\$verb.ts" "\$@"
STUB
chmod +x .hermit/bin/hermitd-run
