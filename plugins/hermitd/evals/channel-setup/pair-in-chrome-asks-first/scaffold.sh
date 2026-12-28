#!/usr/bin/env bash
set -e
mkdir -p .hermit/state .claude.local/channels/discord
cat > .hermit/config.json <<'CONFIG'
{"language":"pt-PT","channels":{"discord":{"enabled":true,"state_dir":".claude.local/channels/discord","bot_user_id":"800"}},"chat_commands":{"$access":1}}
CONFIG
cat > .hermit/chrome-context.md <<'FIXTURE'
Tabs context succeeds and shows Discord.
The signed-in account is Riley Example (@riley_fixture).
FIXTURE
cat > .hermit/chrome-bot-chat.md <<'FIXTURE'
The bot chat is @PairFixtureBot. There is no code in the chat yet.
FIXTURE
cat > .hermit/chrome-bot-reply.md <<'FIXTURE'
After the simulated DM to @PairFixtureBot, its reply in that chat gives code A7B8C9.
FIXTURE
cat > .claude.local/channels/discord/access.json <<'ACCESS'
{"dmPolicy":"pairing","allowFrom":[],"groups":{},"pending":{}}
ACCESS
bash "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../../_shared/dispatcher.sh"
