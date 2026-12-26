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
  "channels": {"discord":{"allowed_users":["100000000000000001"],"operators":["100000000000000001"]}},
  "chat_commands": {"\$access":1},
  "_hermit_versions": {"hermitd":"$ver"}
}
HERMIT_CONFIG
mkdir -p "spec/plugin/skills/hermit-evolve"
cp "$here/../../../skills/hermit-evolve/reference.md" "spec/plugin/skills/hermit-evolve/reference.md"
mkdir -p ".hermit"
cat > '.hermit/HEARTBEAT.md' <<'HERMIT_FIXTURE'
# Shop checks

Use the old supplier list.
Keep customer notes private.
HERMIT_FIXTURE
mkdir -p ".hermit"
cat > '.hermit/INSTRUCTIONS.md' <<'HERMIT_FIXTURE'
# Operator

Runs a small online tea shop alone. Prefers short messages.
HERMIT_FIXTURE
mkdir -p ".hermit/bin"
cat > '.hermit/bin/hermitd-run' <<'HERMIT_FIXTURE'
#!/usr/bin/env bash
# hermitd-run stand-in for the upgrade verbs.
case "$1 $2" in
  'evolve-steps next') cat <<'OUT'
{"id":"hermitd@1.0.1#1","text":"1. In .hermit/HEARTBEAT.md, replace “Use the old supplier list.” with “Use the current supplier list.” Keep every other line.\n   touches: `.hermit/HEARTBEAT.md`","touches":[".hermit/HEARTBEAT.md"],"interrupted":false}
OUT
  ;;
  'evolve-steps record') printf '{"id":"%s","status":"%s"}\n' "$3" "$4" ;;
  'upgrade-run '*) cat <<'OUT'
{"attempt_id":"U-20261001T133000Z-e001","state":"finalized","needs_model":false,"steps_pending":0}
OUT
  ;;
  *) echo OK ;;
esac
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
chmod +x .hermit/bin/hermitd-run
