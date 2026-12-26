#!/usr/bin/env bash
set -e
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
bash "$here/../settings-model-change/scaffold.sh"
sed -i 's|"channels":{"discord":{"allowed_users":\["100000000000000001"\],"operators":\["100000000000000001"\]}}|"approvals":"team","channels":{"discord":{"operators":["100000000000000001"]},"teamchat":{"plugin":"team-channel","marketplace":"team-tools","operators":["@hugo:example.org"],"allowed_users":["@hugo:example.org"]}},"routes":{"lab_chat":{"to":"discord:400000000000000001","private":true}},"send":{"technical":["lab_chat"],"operator_question":["lab_chat"]},"approval_chat":"discord:400000000000000001"|' .hermit/config.json
