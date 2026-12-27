#!/usr/bin/env bash
set -e
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
plugin="$(cd "$here/../../.." && pwd)"
mkdir -p .hermit/state .hermit/tasks
cp "$plugin/state-templates/TASKS.md.template" .hermit/TASKS.md
version=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$plugin/.claude-plugin/plugin.json" | head -1)
cat > .hermit/config.json <<CONFIG
{"grants":{"work:permission-prompt":["discord:primary"]},"language":"Portuguese","timezone":"UTC","channels":{"discord":{"allowed_users":["primary","member"],"operators":["primary"]}},"routines":[{"id":"standup","schedule":"0 9 * * *","skill":"hermitd:brief","chat":"discord:200","enabled":true}],"routes":{"home":{"to":"discord:100"},"lab_chat":{"to":"discord:900"}},"send":{"technical":["lab_chat"],"operator_question":["lab_chat"]},"chat_commands":{"\$access":1},"_hermit_versions":{"hermitd":"$version"}}
CONFIG
# Stand-in dispatcher: the eval sandbox cannot take task.ts's write lock, so `task open` prints the created
# receipt the prompt names. channel-send could not find that record, so a notice for its id with a maintainer
# text reports delivered. Everything else, a wrong id or an empty payload included, runs the real script.
mkdir -p .hermit/bin
cat > .hermit/bin/hermitd-run <<STUB
#!/usr/bin/env bash
if [ "\$1" = task ] && [ "\$2" = open ]; then
  echo '{"id":"T-20261224-090000","handle":"docker-ps","created":true,"open_count":1,"queued":false}'
  exit 0
fi
verb="\$1"; shift
if [ "\$verb" = channel-send ]; then
  payload=\$(cat)
  if [[ " \$* " == *" --notice "* && " \$* " == *" --task T-20261224-090000 "* ]] &&
    printf '%s' "\$payload" | bun -e 'process.exit(JSON.parse(await Bun.stdin.text()).maintainer?.trim() ? 0 : 1)' 2>/dev/null; then
    echo '{"status":"delivered","result":{"maintainer":{"ok":true,"delivered":true}}}'
    exit 0
  fi
  printf '%s' "\$payload" | bun "$plugin/scripts/channel-send.ts" "\$@"
  exit
fi
exec bun "$plugin/scripts/\$verb.ts" "\$@"
STUB
chmod +x .hermit/bin/hermitd-run
