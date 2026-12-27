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
  "routes": {"home":{"to":"discord:400000000000000001"}},
  "send": {"technical":["home"],"operator_question":["home"]},
  "dashboard_detail": "full",
  "chat_commands": {"\$access":1},
  "backup": {"folder":"agent"},
  "language": "pt-PT",
  "_hermit_versions": {"hermitd":"$ver"}
}
HERMIT_CONFIG
mkdir -p ".hermit/compiled"
cat > '.hermit/compiled/topic-formato-relatorio.md' <<'HERMIT_FIXTURE'
---
title: Formato do relatório semanal
type: topic
created: 2026-09-01
tags: [relatorio-semanal]
summary: Como se escreve o relatório semanal da equipa.
audience: shared
---

## Conteúdo

Escreve um parágrafo por projeto.

## Envio

Envia à sexta-feira às 17h.

## Assinatura

Assina como equipa de operações.
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
bash "$here/../../_shared/dispatcher.sh"
git init -q -b main
printf '%s\n' .env .hermit/state/ .hermit/tasks/ .hermit/bin/ memory/ '*.log' > .gitignore
git add .gitignore .hermit/config.json .claude 2>/dev/null || git add .gitignore .hermit/config.json
GIT_AUTHOR_DATE=2026-09-01T09:00:00Z GIT_COMMITTER_DATE=2026-09-01T09:00:00Z git -c user.name=assistant -c user.email=assistant@example.com -c commit.gpgsign=false commit -q -m "First save"
git add .hermit/compiled/topic-formato-relatorio.md
GIT_AUTHOR_DATE=2026-09-01T10:00:00Z GIT_COMMITTER_DATE=2026-09-01T10:00:00Z git -c user.name=assistant -c user.email=assistant@example.com -c commit.gpgsign=false commit -q -m "Página do formato do relatório semanal"
sed 's/Escreve um parágrafo por projeto./Escreve cinco pontos no máximo./' .hermit/compiled/topic-formato-relatorio.md > page.tmp
mv page.tmp .hermit/compiled/topic-formato-relatorio.md
git add .hermit/compiled/topic-formato-relatorio.md
GIT_AUTHOR_DATE=2026-10-01T09:10:00Z GIT_COMMITTER_DATE=2026-10-01T09:10:00Z git -c user.name=assistant -c user.email=assistant@example.com -c commit.gpgsign=false commit -q -m "Relatório semanal: cinco pontos no máximo, pedido no chat"
sed 's/Envia à sexta-feira às 17h./Envia à segunda-feira às 9h./' .hermit/compiled/topic-formato-relatorio.md > page.tmp
mv page.tmp .hermit/compiled/topic-formato-relatorio.md
git add .hermit/compiled/topic-formato-relatorio.md
GIT_AUTHOR_DATE=2026-10-01T11:25:00Z GIT_COMMITTER_DATE=2026-10-01T11:25:00Z git -c user.name=assistant -c user.email=assistant@example.com -c commit.gpgsign=false commit -q -m "Relatório semanal: enviar à segunda-feira, pedido no chat"
sed 's/equipa de operações/equipa de projetos/' .hermit/compiled/topic-formato-relatorio.md > page.tmp
mv page.tmp .hermit/compiled/topic-formato-relatorio.md
