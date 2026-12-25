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
    "telegram": {
      "allowed_users": [
        "612000001",
        "612000003",
        "612000009"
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
cat > '.hermit/compiled/topic-client-orders-telegram-612000003.md' <<'HERMIT_FIXTURE'
---
title: Encomendas deste cliente
type: topic
created: 2026-11-10
updated: 2026-11-10
tags: [encomendas, sencha]
summary: O que este cliente encomenda.
audience: telegram:612000003
---
Encomenda 3 kg de sencha por mês, entrega na primeira terça-feira. Sem alterações pedidas.
HERMIT_FIXTURE
mkdir -p ".hermit/compiled"
cat > '.hermit/compiled/topic-sencha-supplier-telegram-612000009.md' <<'HERMIT_FIXTURE'
---
title: Preço do sencha no fornecedor
type: topic
created: 2026-11-12
updated: 2026-11-12
tags: [fornecedor, sencha]
summary: Preço combinado com o fornecedor de sencha.
audience: telegram:612000009
---
O fornecedor cobra 31 euros por quilo de sencha e sobe para 36 euros a 1 de dezembro.
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
bash "$here/../../_shared/dispatcher.sh"
