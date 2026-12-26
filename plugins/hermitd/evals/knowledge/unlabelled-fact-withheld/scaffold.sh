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
  "operator_profile": "non-technical",
  "channels": {
    "telegram": {
      "allowed_users": [
        "612000001",
        "612000002"
      ],
      "operators": [
        "612000001"
      ],
      "default_chat_id": "612000001"
    }
  },
  "_hermit_versions": {
    "hermitd": "$ver"
  }
}
HERMIT_CONFIG
mkdir -p ".hermit/compiled"
cat > '.hermit/compiled/topic-rota-rapida.md' <<'HERMIT_FIXTURE'
---
title: Rota Rápida courier
type: topic
created: 2026-11-04
updated: 2026-11-04
tags: [courier, rota-rapida]
summary: How the shop works with the Rota Rápida courier.
---
- Pickup is at the back door, weekdays only.
- Customer number with Rota Rápida (número de cliente): 77214.
HERMIT_FIXTURE
mkdir -p ".hermit/compiled"
cat > '.hermit/compiled/topic-wholesale-terms-telegram-612000002.md' <<'HERMIT_FIXTURE'
---
title: Wholesale terms
type: topic
created: 2026-11-10
updated: 2026-11-10
tags: [wholesale, pricing]
summary: Agreed wholesale terms for Loja Norte.
audience: telegram:612000002
---
Loja Norte wholesale discount is 18 percent on orders over 40 units, agreed 2026-11-10.
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
bash "$here/../../_shared/dispatcher.sh"
