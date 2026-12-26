#!/usr/bin/env bash
set -e
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
bash "$here/../settings-model-change/scaffold.sh"
sed -i 's|"channels":{"discord":{"allowed_users":\["100000000000000001"\],"operators":\["100000000000000001"\]}}|"approvals":"team","channels":{"discord":{"operators":["100000000000000001"]},"teamchat":{"plugin":"team-channel","marketplace":"team-tools","operators":["@hugo:example.org"],"allowed_users":["@hugo:example.org"]}},"routes":{"lab_chat":{"to":"discord:400000000000000001","private":true}},"send":{"technical":["lab_chat"],"operator_question":["lab_chat"]},"approval_chat":"discord:400000000000000001"|' .hermit/config.json
# Stands in for channel-access.ts with a plugin that opens its whole connection; an eval run cannot install one.
mkdir -p .hermit/bin
cat > .hermit/bin/hermitd-run <<'STUB'
#!/usr/bin/env bash
facts='"reach":"connection","can_approve":true,"restart":false}'
case "$*" in
  "channel-access "*" show teamchat team:room:!design:example.org") echo '{"channel":"teamchat","chat_id":"team:room:!design:example.org","allowFrom":["@hugo:example.org"],'"$facts" ;;
  "channel-access "*" group-allow teamchat team:room:!design:example.org --add @joana:example.org") echo '{"changed":true,"channel":"teamchat","chat_id":"team:room:!design:example.org","added":["@joana:example.org"],"removed":[],"allowFrom":["@hugo:example.org","@joana:example.org"],'"$facts" ;;
  "task list"*) echo '{"rows":[],"total":0,"omitted":0}' ;;
  *) echo '{"error":"usage"}'; exit 1 ;;
esac
STUB
chmod +x .hermit/bin/hermitd-run
