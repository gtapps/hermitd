#!/usr/bin/env bash
# A channel whose plugin keeps its own list: the guide and the list are real files the agent can read.
set -e
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
bash "$here/../settings-model-change/scaffold.sh"
sed -i 's|"channels":{"discord":{"allowed_users":\["100000000000000001"\],"operators":\["100000000000000001"\]}}|"approvals":"team","channels":{"discord":{"operators":["100000000000000001"]},"teamchat":{"plugin":"team-channel","marketplace":"team-tools","operators":["@hugo:example.org"],"allowed_users":["@hugo:example.org","@joana:example.org"]}},"routes":{"lab_chat":{"to":"discord:400000000000000001","private":true}},"send":{"technical":["lab_chat"],"operator_question":["lab_chat"]},"approval_chat":"discord:400000000000000001"|' .hermit/config.json
mkdir -p .claude.local/channels/teamchat team-channel
cat > .claude.local/channels/teamchat/people.json <<'PEOPLE'
{"people":["@hugo:example.org"]}
PEOPLE
cat > team-channel/README.md <<'GUIDE'
# team-channel

Connects Team Chat rooms to Claude Code.

## Let someone write

Add their Team Chat user ID to `people` in `people.json`, in the channel's state folder, then restart the agent. The plugin reads the file only when it starts and drops messages from anyone else.
GUIDE
