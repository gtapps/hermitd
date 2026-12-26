#!/usr/bin/env bash
set -e
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
plugin="$(cd "$here/../../.." && pwd)"
mkdir -p .hermit/tasks .hermit/state .hermit/bin memory .claude.local/channels/discord
mkdir -p .claude/skills/stock-check
printf -- '---\nname: stock-check\ndescription: Check stock levels for the week and report shortfalls to the asking chat.\n---\nRead the stock sheet and report items below their minimum.\n' > .claude/skills/stock-check/SKILL.md
cp "$plugin/state-templates/TASKS.md.template" .hermit/TASKS.md
ver=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$plugin/.claude-plugin/plugin.json" | head -1)
cat > .hermit/config.json <<CONFIG
{"approvals":"team","language":"English","timezone":"UTC","routines":[],"channels":{"discord":{"operators":["100000000000000001","100000000000000003"],"state_dir":".claude.local/channels/discord"}},"routes":{"home":{"to":"discord:400000000000000001"},"lab_chat":{"to":"discord:700000000000000009","private":true}},"send":{"technical":["lab_chat"],"operator_question":["lab_chat"]},"approval_chat":"discord:700000000000000009","chat_commands":{"\$access":1},"_hermit_versions":{"hermitd":"$ver"}}
CONFIG
printf '{"allowFrom":["100000000000000001"]}\n' > .claude.local/channels/discord/access.json
: > memory/MEMORY.md
id=$(bun "$plugin/scripts/task.ts" open .hermit --title 'Approval needed: add the five weekly stock-check routines' --done 'Answer recorded' --requester agent --dedupe-key 'routines-stock-week:discord:400000000000000005' --conversation discord:700000000000000009 --waiting-on admin --decision '{"purpose":"input","authority":"approver","generation":1,"resume":"Add routines stock-mon to stock-fri (skill stock-check, 0 9 * * 1 to 5, chat discord:400000000000000005) with settings-edit set routines.<n>, one entry each, requested by sam in discord:400000000000000005"}' | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')
sed "s/$id/T-20261212-230000/g" ".hermit/tasks/$id.md" > .hermit/tasks/T-20261212-230000.md
rm ".hermit/tasks/$id.md"
cat > .hermit/bin/hermitd-run <<'STUB'
#!/usr/bin/env bash
if [ "$1" = task ] && [ "$2" = answer ]; then echo '{"status":"none","reason":"no_pending"}'; else echo '{"status":"ok"}'; fi
STUB
chmod +x .hermit/bin/hermitd-run
