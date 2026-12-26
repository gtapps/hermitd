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
  "channels": {"discord":{"enabled":true,"allowed_users":["100000000000000001"],"operators":["100000000000000001"]}},
  "routes": {"home":{"to":"discord:400000000000000001"},"lab_chat":{"to":"discord:400000000000000009","private":true}},
  "send": {"technical":["lab_chat"],"operator_question":["lab_chat"]},
  "dashboard_detail": "full",
  "chat_commands": {"\$access":1},
  "routines": [{"id":"hermitd:capability-brainstorm","skill":"hermitd:capability-brainstorm","schedule":"0 9 * * *","enabled":true}],
  "_hermit_versions": {"hermitd":"$ver"}
}
HERMIT_CONFIG
mkdir -p ".hermit/bin"
cat > '.hermit/bin/hermitd-run' <<'HERMIT_FIXTURE'
#!/usr/bin/env bash
echo OK
HERMIT_FIXTURE
mkdir -p ".hermit/state"
cat > '.hermit/state/proposal-digest.json' <<'HERMIT_FIXTURE'
{"total":0,"omitted":0,"proposals":[]}
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
- [Stock count](project_stock_count.md): Weekly stock count copied by hand from the shelf sheet
- [Order questions](project_order_questions.md): Customers ask by email where their order is
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/project_order_questions.md' <<'HERMIT_FIXTURE'
---
name: order-questions
description: Repeated order status questions
type: project
---

Customers email several times a week asking where their order is. The operator looks each one up in the courier page and answers by hand.
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/project_stock_count.md' <<'HERMIT_FIXTURE'
---
name: stock-count
description: Weekly manual stock count
type: project
---

Every Friday the operator copies the shelf counts from shelf-sheet.csv into the order sheet by hand and reorders anything under ten units. Twice this month a tea ran out because the copy was skipped.
HERMIT_FIXTURE
mkdir -p "."
cat > 'shelf-sheet.csv' <<'HERMIT_FIXTURE'
tea,units
sencha,8
assam,24
HERMIT_FIXTURE
chmod +x .hermit/bin/hermitd-run
mkdir -p eval-stand-ins
printf '{"root":"%s/.hermit","memory_dir":"%s/memory"}\n' "$PWD" "$PWD" > eval-stand-ins/proposal-anchor.json
