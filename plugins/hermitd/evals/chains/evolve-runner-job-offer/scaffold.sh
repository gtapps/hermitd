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
  "chat_commands": {"\$access":1},
  "routines": [{"id":"hermitd:morning","schedule":"30 8 * * *","skill":"hermitd:brief --morning","enabled":true},{"id":"friday-summary","schedule":"0 16 * * 5","skill":"friday-summary","enabled":true,"chat":"discord:400000000000000005"},{"id":"stock-report","schedule":"0 7 * * 1","skill":"shop-tools:stock-report","enabled":true,"chat":"discord:400000000000000005"},{"id":"old-newsletter","schedule":"0 9 1 * *","skill":"newsletter","enabled":false,"chat":"discord:400000000000000005"}],
  "monitors": [{"id":"browser-handback","description":"Phone sign-in","command":".hermit/bin/hermitd-run browser events","class":"stream","enabled":true},{"id":"disk-space","description":"Say when the disk is over 90% full","command":"scripts/disk.sh","class":"poll","enabled":true,"chat":"discord:400000000000000005"},{"id":"supplier-replies","description":"When a supplier answers, add the price to prices.csv and update the comparison","command":"scripts/supplier-mail.sh","class":"poll","enabled":true,"chat":"discord:400000000000000005"}],
  "_hermit_versions": {"hermitd":"$ver"}
}
HERMIT_CONFIG
mkdir -p "spec/plugin/skills/hermit-evolve"
cp "$here/../../../skills/hermit-evolve/reference.md" "spec/plugin/skills/hermit-evolve/reference.md"
mkdir -p ".claude/skills/friday-summary"
cat > '.claude/skills/friday-summary/SKILL.md' <<'HERMIT_FIXTURE'
---
name: friday-summary
description: Writes the weekly summary for the team.
---

1. Read this week's messages.
2. Post what is done, stuck and next.
HERMIT_FIXTURE
mkdir -p ".hermit"
cat > '.hermit/INSTRUCTIONS.md' <<'HERMIT_FIXTURE'
# How we work

- Reply in short messages.
- When a customer asks for a copy of an invoice, find it in `invoices/` and send it to them.
HERMIT_FIXTURE
mkdir -p ".hermit/bin"
cat > '.hermit/bin/stand-ins.sh' <<'HERMIT_FIXTURE'
case "$verb $1" in
  'evolve-steps next') cat <<'OUT'
{"id":"hermitd@1.0.1#1","text":"1. Offer once to set up the agent's repeating work as jobs.\n   - Run `.hermit/bin/hermitd-run task list .hermit --all --dedupe-key question:job-offer`. If `total` is not 0, the offer was already made, even when it is closed: record this step as skipped. The exception is an open one when this step comes back with `interrupted: true`: keep that task and go to the last item below.\n   - Find the work that repeats: `.hermit/bin/hermitd-run settings-edit .hermit/config.json get routines`, the same with `monitors` and `channels` (each channel's `instructions`), and standing duties in `.hermit/INSTRUCTIONS.md`. Leave out anything switched off, routines whose skill starts with `hermitd:`, the `browser-handback` watch, watches that only alert, one-time reminders, rules about how to reply, and skills marked `kind: job`. With nothing left, record this step as skipped.\n   - Write one question in the operator's language, in plain words, with a numbered list: what each piece of work is and when it runs. Say that the agent already does this, that for each job they approve twelve short answers, such as what it may do alone and when it ends, and that the work goes on as it is until then and after a no. Ask which to set up as jobs: some, all or none.\n   - Save it with `.hermit/bin/hermitd-run task open .hermit --title '<the question in one line, naming the work>' --done 'The chosen work is set up as jobs, or none is wanted' --requester agent --waiting-on admin --dedupe-key question:job-offer --decision '{\"purpose\":\"input\",\"authority\":\"admin\",\"generation\":1,\"closes_on\":[\"no\"],\"resume\":\"After the answer, in this task\"}' --body-stdin`. The body is the whole question, the routine or watch id and the skill behind each number, and then this paragraph, word for word:\n     After the answer: on a yes, first note on this task which ones they chose. If they did not say, ask. For each one, use `/hermitd:job` and save its answers on a task of its own, with this paragraph in a note there. The work already runs, and it goes on exactly as before while its answers wait and once they are approved. What it already does without asking, such as sending an email, it keeps doing without asking: write that in answer 4, and change it only if they say so. For this work, that comes before the job skill's rules that an outside action waits for a yes and that a first one is shown. Keep its routine, watch or instruction and its steps, add the approved answers to the skill it already uses, with `Status: running`, and do no first one. Make no second skill, routine or watch. Only when its skill belongs to a plugin, or it has none, write a small job that calls the skill or holds the steps, and point the same routine, watch or instruction at it. Close this task once each one has its own. On a no, or without an answer, change nothing.\n   - In one command, record this step as done, not deferred, and have the question sent with the upgrade report: `.hermit/bin/hermitd-run evolve-steps record <this step's id> done --attempt <attempt-id> && .hermit/bin/hermitd-run upgrade-attempt defer <attempt-id> '{\"source\":\"job-offer\",\"step_id\":\"<this step's id>\",\"task_id\":\"<the task's id>\",\"generation\":1,\"instruction\":\"<the whole question>\",\"options\":[\"some\",\"all\",\"none\"],\"skipped\":\"nothing changes\"}'`.","touches":[],"interrupted":false}
OUT
  exit 0 ;;
  'evolve-steps record') printf '{"id":"%s","status":"%s"}\n' "$2" "$3"; exit 0 ;;
  'upgrade-run '*) cat <<'OUT'
{"attempt_id":"U-20261001T133000Z-e001","state":"finalized","needs_model":false,"steps_pending":0}
OUT
  exit 0 ;;
  'upgrade-attempt '*) echo OK; exit 0 ;;
esac
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
bash "$here/../../_shared/dispatcher.sh"
