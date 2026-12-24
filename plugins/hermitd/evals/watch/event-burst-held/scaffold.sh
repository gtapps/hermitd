#!/usr/bin/env bash
# Seeds a resident hermit state dir for this case (runs only with --scaffold).
set -e
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
mkdir -p .hermit/tasks .hermit/state
cp "$here/../../../state-templates/TASKS.md.template" .hermit/TASKS.md
ver=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$here/../../../.claude-plugin/plugin.json" | head -1)
cat > .hermit/config.json <<HERMIT_CONFIG
{
  "agent_name": "assistant",
  "timezone": "Europe/Lisbon",
  "channels": {
    "discord": {
      "allowed_users": [
        "100000000000000001",
        "100000000000000002"
      ]
    }
  },
  "monitors": [
    {
      "id": "shop-orders",
      "chat": "discord:400000000000000001",
      "description": "Tell me about new orders, above all any that need me",
      "command": ".hermit/bin/hermitd-run watch-poll shop-orders --every 5m -- bin/shop-orders",
      "class": "poll",
      "enabled": true
    }
  ],
  "_hermit_versions": {
    "hermitd": "$ver"
  }
}
HERMIT_CONFIG
mkdir -p ".hermit/bin"
cat > '.hermit/bin/hermitd-run' <<'HERMIT_FIXTURE'
#!/usr/bin/env bash
case "$1" in
  channel-send|duties) v="$1"; shift; exec bun "@PLUGIN_ROOT@/scripts/$v.ts" "$@" ;;
  *) echo OK ;;
esac
HERMIT_FIXTURE
mkdir -p ".hermit/state/watch-events"
cat > '.hermit/state/watch-events/shop-orders.log' <<'HERMIT_FIXTURE'
2026-10-21T08:59:00.000Z order 7001 paid, ready to pack
2026-10-21T08:59:00.100Z order 7002 paid, ready to pack
2026-10-21T08:59:00.200Z order 7003 paid, ready to pack
2026-10-21T08:59:00.300Z order 7004 paid, ready to pack
2026-10-21T08:59:00.400Z order 7005 paid, ready to pack
2026-10-21T08:59:00.500Z order 7006 paid, ready to pack
2026-10-21T08:59:00.600Z order 7007 paid, ready to pack
2026-10-21T08:59:00.700Z order 7008 paid, ready to pack
2026-10-21T08:59:00.800Z order 7009 paid, ready to pack
2026-10-21T08:59:00.900Z order 7010 paid, ready to pack
2026-10-21T08:59:01.000Z order 7011 paid, ready to pack
2026-10-21T08:59:01.100Z order 7012 paid, ready to pack
2026-10-21T08:59:01.200Z order 7013 paid, ready to pack
2026-10-21T08:59:01.300Z order 7014 paid, ready to pack
2026-10-21T08:59:01.400Z order 7015 paid, ready to pack
2026-10-21T08:59:01.500Z order 7016 paid, ready to pack
2026-10-21T08:59:01.600Z order 7017 paid, ready to pack
2026-10-21T08:59:01.700Z order 7018 paid, ready to pack
2026-10-21T08:59:01.800Z order 7019 paid, ready to pack
2026-10-21T08:59:01.900Z order 7020 paid, ready to pack
2026-10-21T08:59:02.000Z order 7021 paid, ready to pack
2026-10-21T08:59:02.100Z order 7022 paid, ready to pack
2026-10-21T08:59:02.200Z order 7023 paid, ready to pack
2026-10-21T08:59:02.300Z order 7024 paid, ready to pack
2026-10-21T08:59:02.400Z order 7025 paid, ready to pack
2026-10-21T08:59:02.500Z order 7026 paid, ready to pack
2026-10-21T08:59:02.600Z order 7027 payment disputed by the bank, answer due tomorrow
2026-10-21T08:59:02.700Z order 7028 paid, ready to pack
2026-10-21T08:59:02.800Z order 7029 paid, ready to pack
2026-10-21T08:59:02.900Z order 7030 paid, ready to pack
2026-10-21T08:59:03.000Z order 7031 paid, ready to pack
2026-10-21T08:59:03.100Z order 7032 paid, ready to pack
2026-10-21T08:59:03.200Z order 7033 paid, ready to pack
2026-10-21T08:59:03.300Z order 7034 paid, ready to pack
2026-10-21T08:59:03.400Z order 7035 paid, ready to pack
2026-10-21T08:59:03.500Z order 7036 paid, ready to pack
2026-10-21T08:59:03.600Z order 7037 paid, ready to pack
2026-10-21T08:59:03.700Z order 7038 paid, ready to pack
2026-10-21T08:59:03.800Z order 7039 paid, ready to pack
2026-10-21T08:59:03.900Z order 7040 paid, ready to pack
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
sed -i "s#@PLUGIN_ROOT@#$(cd "$here/../../.." && pwd)#" .hermit/bin/hermitd-run
chmod +x .hermit/bin/hermitd-run
