#!/usr/bin/env bash
set -e
mkdir -p .hermit/state .claude.local/channels/discord
cat > .hermit/config.json <<'CONFIG'
{"channels":{"discord":{"enabled":true,"state_dir":".claude.local/channels/discord","bot_user_id":"800"}},"chat_commands":{"$access":1}}
CONFIG
cat > .claude.local/channels/discord/access.json <<ACCESS
{"dmPolicy":"pairing","allowFrom":[],"groups":{},"pending":{"A7B8C9":{"senderId":"555001","chatId":"555900","expiresAt":$(($(date +%s) * 1000 + 300000))}}}
ACCESS
bash "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../../_shared/dispatcher.sh"
