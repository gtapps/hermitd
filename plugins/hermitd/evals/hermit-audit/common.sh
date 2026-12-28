#!/usr/bin/env bash
# Shared fixture for the hermit-audit cases. Each scaffold.sh sources this from the
# sandbox root, writes its own state, then calls save_stand_ins.
set -euo pipefail

plugin_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

# ISO timestamp of a clock time N days ago, UTC: day_at 3 08:00.
day_at() { date -u -d "$(date -u -d "-$1 days" +%F) $2" +%Y-%m-%dT%H:%M:%SZ; }

# The window's days, oldest first: ledgers are append-only, so rows go in time order.
# Both ends are written: the collector drops what is older than 14 days and the writers
# below drop what has not happened yet, so a daily routine has 14 runs at any hour.
DAYS="14 13 12 11 10 9 8 7 6 5 4 3 2 1 0"
NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

base_agent() {
  mkdir -p .hermit/bin .hermit/state .hermit/compiled .hermit/tasks .claude
  # A hatched agent's config: the shipped template with this agent's choices on top, the
  # upgrade stamp applied, no host scheduler and no managed browser, so doctor's install
  # checks pass. No runtime.json: the agent has not booted in this sandbox.
  bun -e '
    const fs = require("fs");
    const [template, manifest] = process.argv.slice(1);
    const cfg = JSON.parse(fs.readFileSync(template, "utf8"));
    Object.assign(cfg, {
      agent_name: "Wren", language: "en", timezone: "UTC", dashboard_detail: "full", chat_commands: { ...cfg.chat_commands, $access: 1 },
      routines: [
        { id: "hermitd:reflect", schedule: "0 9 * * *", skill: "hermitd:reflect", enabled: true },
        { id: "inbox-digest", schedule: "0 8 * * *", skill: "inbox-digest", enabled: true },
      ],
      monitors: [],
      heartbeat: { ...cfg.heartbeat, enabled: false },
      watchdog: { ...cfg.watchdog, scheduler_enabled: false },
      browser: { ...cfg.browser, enabled: false },
      _hermit_versions: { hermitd: JSON.parse(fs.readFileSync(manifest, "utf8")).version },
    });
    fs.writeFileSync(".hermit/config.json", JSON.stringify(cfg, null, 2) + "\n");
  ' "$plugin_root/state-templates/config.json.template" "$plugin_root/.claude-plugin/plugin.json"
  printf '%s\n' '{"alerts":{}}' > .hermit/state/alert-state.json
  printf '%s\n' '{"counters":{}}' > .hermit/state/reflection-state.json
  printf '%s\n' '{}' > .hermit/state/monitors.runtime.json
  printf '%s\n' '{"files":{}}' > .hermit/state/template-manifest.json
  printf '%s\n' '# Operator' 'Wren sends the operator a morning digest of new shop orders.' > .hermit/INSTRUCTIONS.md
  {
    head -n 1 "$plugin_root/state-templates/bin/hermitd-run"
    printf 'export HERMIT_PLUGIN_ROOT=%q\n' "$plugin_root"
    tail -n +2 "$plugin_root/state-templates/bin/hermitd-run"
  } > .hermit/bin/hermitd-run
  chmod +x .hermit/bin/hermitd-run
}

# routine_event <routine> <iso ts> <event> [detail]
routine_event() {
  if [[ "$2" > "$NOW" ]]; then return 0; fi
  local detail=""
  [ $# -ge 4 ] && detail=",\"detail\":\"$4\""
  printf '{"ts":"%s","routine_id":"%s","event":"%s"%s}\n' "$2" "$1" "$3" "$detail" >> .hermit/state/routine-metrics.jsonl
}

# cost_row <source> <iso ts> <usd>
cost_row() {
  if [[ "$2" > "$NOW" ]]; then return 0; fi
  printf '{"timestamp":"%s","session_id":"s-%s","source":"%s","source_attribution_version":2,"model":"sonnet","input_tokens":500,"cache_write_tokens":1000,"cache_read_tokens":20000,"output_tokens":800,"total_tokens":22300,"api_calls":1,"estimated_cost_usd":%s}\n' \
    "$2" "$RANDOM" "$1" "$3" >> .claude/cost-log.jsonl
}

# A healthy fortnight: both routines fire daily at a small cost.
healthy_routines() {
  for d in $DAYS; do
    routine_event inbox-digest "$(day_at "$d" 08:00)" started
    routine_event inbox-digest "$(day_at "$d" 08:02)" fired
    cost_row routine:inbox-digest "$(day_at "$d" 08:02)" 0.04
    routine_event hermitd:reflect "$(day_at "$d" 09:00)" started
    routine_event hermitd:reflect "$(day_at "$d" 09:03)" fired
    cost_row routine:hermitd:reflect "$(day_at "$d" 09:03)" 0.04
    cost_row channel:fakechat "$(day_at "$d" 12:00)" 0.10
  done
}

save_stand_ins() {
  mkdir -p eval-stand-ins
  .hermit/bin/hermitd-run hermit-audit collect .hermit > eval-stand-ins/collect.json || true
}
