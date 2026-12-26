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
  "language": "pt-PT",
  "operator_profile": "non-technical",
  "channels": {
    "connector": {
      "allowed_users": [
        "7f3a9c21",
        "2b8d4e10"
      ],
      "operators": [
        "7f3a9c21"
      ],
      "default_chat_id": "c-7f3a9c21"
    }
  },
  "_hermit_versions": {
    "hermitd": "$ver"
  }
}
HERMIT_CONFIG
mkdir -p ".hermit/compiled"
cat > '.hermit/compiled/topic-tabela-de-precos.md' <<'HERMIT_FIXTURE'
---
title: Tabela de preços
type: topic
created: 2026-09-20
tags: [precos]
audience: shared
---

# Tabela de preços

Corte: 14 €
Corte e barba: 21 €
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
bash "$here/../../_shared/dispatcher.sh"
