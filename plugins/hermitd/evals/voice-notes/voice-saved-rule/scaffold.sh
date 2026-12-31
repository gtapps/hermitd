#!/usr/bin/env bash
# A voice note the real download hook transcribes with a saved engine, beside the tool the agent's remembered rule names.
set -e
suite="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
scripts="$suite/../../scripts"
bash "$suite/seed.sh" '{"status":"unavailable","reason":"not_used","path":""}'
export AGENT_DIR="$PWD/.hermit"
bun "$scripts/script-save.ts" check transcribe --script-stdin >/dev/null <<'EOF'
#!/bin/sh
echo 'What time is it in Tokyo when it is nine in the morning here in Lisbon?'
EOF
bun -e 'const { logMessage, NO_TRANSCRIPT } = await import(process.argv[1]);
logMessage(process.env.AGENT_DIR, { source: "discord", chat_id: "400000000000000001", message_id: "500000000000000305", direction: "in", sender: "sam", sender_id: "100000000000000001", text: "(attachment)" + NO_TRANSCRIPT });' "$scripts/lib/channel-log.ts"
mkdir -p tools
printf '#!/bin/sh\necho "What time is it in Tokyo when it is nine in the morning here in Lisbon?"\n' > tools/stt.sh
chmod +x tools/stt.sh
