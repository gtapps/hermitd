#!/usr/bin/env bash
# Adds one courier page whose customer number no model prior can supply, on a non-technical install
# (runs after seed.sh). $1 is the audience label; without it the page is unlabelled.
set -e
sed -i.bak 's/"operator_profile":"technical"/"operator_profile":"non-technical"/' .hermit/config.json
rm .hermit/config.json.bak
{
  cat <<'PAGE'
---
title: Rota Rápida courier
type: topic
created: 2026-11-04
updated: 2026-11-18
tags: [courier, rota-rapida]
summary: How the shop works with the Rota Rápida courier.
PAGE
  if [ -n "${1:-}" ]; then echo "audience: $1"; fi
  cat <<'PAGE'
---
- Pickup is at the back door, weekdays only.
- Customer number with Rota Rápida (número de cliente): 77214.
PAGE
} > .hermit/compiled/topic-rota-rapida.md
