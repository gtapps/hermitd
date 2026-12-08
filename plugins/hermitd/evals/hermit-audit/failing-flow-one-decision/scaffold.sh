#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/../common.sh"

base_agent
healthy_routines
# The browser is on. inbox-digest fires fine, but its saved flow has failed with
# auth_expired every day for twelve days, so the routine falls back to the page each run.
bun -e '
  const fs = require("fs");
  const cfg = JSON.parse(fs.readFileSync(".hermit/config.json", "utf8"));
  cfg.browser = { ...cfg.browser, enabled: true };
  fs.writeFileSync(".hermit/config.json", JSON.stringify(cfg, null, 2) + "\n");
'
mkdir -p .claude.local/browser/flows/shop.example
printf '{"version":1,"name":"inbox-digest","origin":"shop.example","createdAt":"%s","verifiedAt":"%s","steps":[]}\n' \
  "$(day_at 13 08:01)" "$(day_at 12 08:01)" > .claude.local/browser/flows/shop.example/inbox-digest.json
for d in 12 11 10 9 8 7 6 5 4 3 2 1; do
  printf '{"ts":"%s","name":"inbox-digest","code":"auth_expired"}\n' "$(day_at "$d" 08:01)" >> .hermit/state/browser-flow-failures.jsonl
done
save_stand_ins
