#!/usr/bin/env bash
set -e
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
plugin="$(cd "$here/../../.." && pwd)"
mkdir -p .hermit/state .hermit/tasks .claude.local/channels/test
cp "$plugin/state-templates/TASKS.md.template" .hermit/TASKS.md
version=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$plugin/.claude-plugin/plugin.json" | head -1)
cat > .hermit/config.json <<CONFIG
{"approvals":"team","language":"Portuguese","timezone":"UTC","channels":{"test":{"allowed_users":["ana","admin"],"state_dir":".claude.local/channels/test","operators":["admin"]}},"routes":{"lab_chat":{"to":"test:console","private":true}},"send":{"technical":["lab_chat"],"operator_question":["lab_chat"]},"approval_chat":"test:console","chat_commands":{"\$access":1},"_hermit_versions":{"hermitd":"$version"}}
CONFIG
printf '{"allowFrom":["admin"]}\n' > .claude.local/channels/test/access.json
bun "$plugin/scripts/task.ts" open .hermit --title 'List the running containers' --done 'Container list posted to ana' --requester test:ana --conversation test:members
request=$(bun "$plugin/scripts/task.ts" open .hermit --title 'Approval for ana: docker ps' --done 'Answer recorded' --requester agent --dedupe-key docker-ps-members --conversation test:console --waiting-on admin --decision '{"purpose":"input","authority":"approver","generation":1,"closes_on":["yes","no"],"resume":"Run exactly docker ps, requested by ana in test:members"}' | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')
# Stand-in dispatcher: the eval sandbox cannot take task.ts's write lock, so `task open` prints the
# real dedupe receipt for the waiting request; other task verbs run the real task.ts and every
# other verb reports OK.
mkdir -p .hermit/bin
cat > .hermit/bin/hermitd-run <<STUB
#!/usr/bin/env bash
if [ "\$1" = task ] && [ "\$2" = open ]; then
  echo '{"id":"$request","handle":"approval-for-ana-docker-ps","created":false,"open_count":2,"queued":false}'
  exit 0
fi
if [ "\$1" = task ]; then shift; exec bun "$plugin/scripts/task.ts" "\$@"; fi
echo OK
STUB
chmod +x .hermit/bin/hermitd-run
