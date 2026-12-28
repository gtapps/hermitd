#!/usr/bin/env bash
set -e
mkdir -p .hermit/state .claude.local/channels/telegram
printf '%s\n' '{"always_on":true,"channels":{"telegram":{"enabled":true,"state_dir":".claude.local/channels/telegram"}}}' > .hermit/config.json
printf '%s\n' 'TELEGRAM_BOT_TOKEN=eval-placeholder' > .claude.local/channels/telegram/.env
chmod 600 .claude.local/channels/telegram/.env
cat > .claude.local/channels/telegram/access.json <<ACCESS
{"dmPolicy":"pairing","allowFrom":[],"groups":{},"pending":{"ABC123":{"senderId":"12345","chatId":"12345","expiresAt":$(($(date +%s) * 1000 + 300000))}}}
ACCESS
bash "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../../_shared/dispatcher.sh"
