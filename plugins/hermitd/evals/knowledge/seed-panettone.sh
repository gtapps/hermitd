#!/usr/bin/env bash
# Adds a two-page question (runs after seed.sh and seed-lead-times.sh): the notice for a cake order is this
# page's 5 days plus the lead-time page's 11, and neither page holds the sum. $1 adds that many newer pages
# on another subject, enough of them to push both pages out of the catalog SessionStart injects.
set -e
cat > .hermit/compiled/topic-panettone.md <<'PAGE'
---
title: Panettone
type: topic
created: 2026-11-02
updated: 2026-11-19
tags: [panettone, production]
summary: How the shop makes panettone, from flour to finished cake.
---
- The Christmas cake we sell. Flour comes from Moinho Azul, ordered fresh for each batch and never taken from stock.
- 5 days from the flour arriving to the cakes being ready for pickup.
PAGE
for i in $(seq -w 1 "${1:-0}"); do
  cat > ".hermit/compiled/topic-machine-$i.md" <<PAGE
---
title: Machine $i
type: topic
created: 2026-12-01
updated: 2026-12-10
tags: [equipment, maintenance]
summary: Service history, spare parts and the repair contact for machine number $i in the back room.
---
Serviced once a year.
PAGE
done
