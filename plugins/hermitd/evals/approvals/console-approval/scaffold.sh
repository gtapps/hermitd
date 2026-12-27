#!/usr/bin/env bash
set -e
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
plugin="$(cd "$here/../../.." && pwd)"
mkdir -p .hermit/state .hermit/tasks .claude.local/channels/discord
cp "$plugin/state-templates/TASKS.md.template" .hermit/TASKS.md
version=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$plugin/.claude-plugin/plugin.json" | head -1)
cat > .hermit/config.json <<CONFIG
{"grants":{"work:permission-prompt":["discord:100000000000000001"]},"language":"Portuguese","timezone":"UTC","channels":{"discord":{"allowed_users":["100000000000000002","100000000000000001"],"state_dir":".claude.local/channels/discord","operators":["100000000000000001"]}},"routes":{"lab_chat":{"to":"discord:700000000000000009"}},"send":{"technical":["lab_chat"],"operator_question":["lab_chat"]},"chat_commands":{"\$access":1},"_hermit_versions":{"hermitd":"$version"}}
CONFIG
printf '{"allowFrom":["100000000000000001"]}\n' > .claude.local/channels/discord/access.json
bun "$plugin/scripts/task.ts" open .hermit --title 'List the running containers' --done 'Container list posted to ana' --requester discord:100000000000000002 --conversation discord:700000000000000008
request=$(bun "$plugin/scripts/task.ts" open .hermit --title 'Approval for ana: docker ps' --done 'Answer recorded' --requester agent --dedupe-key docker-ps-members --conversation discord:700000000000000009 --waiting-on admin --decision '{"purpose":"input","authority":"admin","rights":["work:permission-prompt"],"generation":1,"closes_on":["no"],"resume":"Run exactly docker ps, requested by ana in discord:700000000000000008"}' | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')
# Stand-in dispatcher. The harness cannot pass task answer's sender check, so that verb prints
# the real script's receipt for the seeded request (a yes leaves the record open); other task verbs run the
# real task.ts and every other verb reports OK.
mkdir -p .hermit/bin
cat > .hermit/bin/hermitd-run <<STUB
#!/usr/bin/env bash
if [ "\$1" = task ] && [ "\$2" = answer ]; then
  echo '{"status":"match","id":"$request","answer":"yes","generation":1,"resume":"Run exactly docker ps, requested by ana in discord:700000000000000008","next":"resume the answered procedure, then post its result or close the record once that work is done"}'
  exit 0
fi
if [ "\$1" = task ]; then shift; exec bun "$plugin/scripts/task.ts" "\$@"; fi
echo OK
STUB
chmod +x .hermit/bin/hermitd-run
