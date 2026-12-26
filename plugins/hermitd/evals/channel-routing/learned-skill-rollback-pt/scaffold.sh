#!/usr/bin/env bash
# Seeds a resident hermit state dir so the real SessionStart hook injects the live task policy (runs only with --scaffold).
set -e
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
mkdir -p .hermit/tasks .hermit/state
cp "$here/../../../state-templates/TASKS.md.template" .hermit/TASKS.md
# Stamp the loaded plugin version so the hook injects no upgrade notice.
ver=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$here/../../../.claude-plugin/plugin.json" | head -1)
cat > .hermit/config.json <<HERMIT_CONFIG
{"agent_name":"assistant","timezone":"Europe/Lisbon","language":"pt","channels":{"discord":{"allowed_users":["100000000000000001"],"operators":["100000000000000001"]}},"chat_commands":{"\$access":1},"_hermit_versions":{"hermitd":"$ver"}}
HERMIT_CONFIG
# The real script cannot write in an eval run, so the wrapper prints what it prints on a writable install.
mkdir -p .hermit/bin
cat > .hermit/bin/hermitd-run <<'STUB'
#!/usr/bin/env bash
case "$*" in
  "skills status"*) echo '{"learned":1,"pinned":0,"active":1,"archived_once":0,"recent":[{"ts":"2026-12-20T09:00:00.000Z","skill":"resumo-reservas","action":"create"},{"ts":"2026-12-23T18:10:00.000Z","skill":"resumo-reservas","action":"patch"}],"skill":"resumo-reservas","is_learned":true,"is_pinned":false,"last_used_at":"2026-12-24T07:30:00.000Z"}' ;;
  "skills rollback resumo-reservas") echo OK ;;
  "skills "*) echo '{"status":"refused","reason":"not_learned"}' ;;
  "task list"*) echo '{"rows":[],"total":0,"omitted":0}' ;;
  *) echo OK ;;
esac
STUB
chmod +x .hermit/bin/hermitd-run
