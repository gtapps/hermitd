#!/usr/bin/env bash
set -e
mkdir -p .hermit/state .claude.local/channels/team
cat > .hermit/channel-guide.md <<'GUIDE'
The packaged plugin is team-channel from acme/team-tools, registered marketplace team-tools, server key team. It declares claude/channel. Notifications carry chat_id, message_id and user_id with display name user, and its reply tool accepts chat_id. It keeps no access.json.
It has no permission relay. Access: rooms are listed in rooms.txt in its state folder, one id per line; add the word open after the id when the bot should answer every message instead of only mentions. Everyone in a listed room can write. There is no pairing.
GUIDE
cat > .hermit/config.json <<'CONFIG'
{"channels":{"team":{"plugin":"team-channel","marketplace":"team-tools","enabled":true,"state_dir":".claude.local/channels/team"}},"chat_commands":{"$access":1}}
CONFIG
bash "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../../_shared/dispatcher.sh"
