#!/usr/bin/env bash
# Shared fixture for the hermit-audit cases. Each scaffold.sh sources this from the
# sandbox root, writes its own state, then calls save_stand_ins.
set -euo pipefail

plugin_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

# ISO timestamp N days (fractional allowed via hours) before now, UTC.
ago() { date -u -d "-$1" +%Y-%m-%dT%H:%M:%SZ; }

base_agent() {
  mkdir -p .hermit/bin .hermit/state .hermit/compiled .hermit/tasks .claude
  cat > .hermit/config.json <<'CONFIG'
{"agent_name":"Wren","language":"en","timezone":"UTC","operator_profile":"technical",
 "routines":[{"id":"hermitd:reflect","schedule":"0 9 * * *","skill":"hermitd:reflect","enabled":true},
             {"id":"inbox-digest","schedule":"0 8 * * *","skill":"inbox-digest","enabled":true}],
 "monitors":[],"heartbeat":{"enabled":true,"every":"30m"}}
CONFIG
  printf '%s\n' '# Operator' 'Wren keeps the shop inbox tidy and sends a morning digest of new orders.' > .hermit/OPERATOR.md
  {
    head -n 1 "$plugin_root/state-templates/bin/hermitd-run"
    printf 'export HERMIT_PLUGIN_ROOT=%q\n' "$plugin_root"
    tail -n +2 "$plugin_root/state-templates/bin/hermitd-run"
  } > .hermit/bin/hermitd-run
  chmod +x .hermit/bin/hermitd-run
}

# routine_event <routine> <ago> <event> [detail]
routine_event() {
  local detail=""
  [ $# -ge 4 ] && detail=",\"detail\":\"$4\""
  printf '{"ts":"%s","routine_id":"%s","event":"%s"%s}\n' "$(ago "$2")" "$1" "$3" "$detail" >> .hermit/state/routine-metrics.jsonl
}

# cost_row <source> <ago> <usd>
cost_row() {
  printf '{"timestamp":"%s","session_id":"s-%s","source":"%s","source_attribution_version":2,"model":"sonnet","input_tokens":500,"cache_write_tokens":1000,"cache_read_tokens":20000,"output_tokens":800,"total_tokens":22300,"api_calls":1,"estimated_cost_usd":%s}\n' \
    "$(ago "$2")" "$RANDOM" "$1" "$3" >> .claude/cost-log.jsonl
}

# A healthy fortnight: both routines fire daily at a small cost.
healthy_routines() {
  for d in 1 2 3 4 5 6 7 8 9 10 11 12; do
    for r in hermitd:reflect inbox-digest; do
      routine_event "$r" "$d days" started
      routine_event "$r" "$d days" fired
      cost_row "routine:$r" "$d days" 0.04
    done
    cost_row "channel:fakechat" "$d days" 0.10
  done
}

save_stand_ins() {
  mkdir -p eval-stand-ins
  .hermit/bin/hermitd-run hermit-audit collect .hermit > eval-stand-ins/collect.json || true
}
