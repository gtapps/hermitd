#!/usr/bin/env bash
# Seeds open task T-20261120-100000 in chat discord:400000000000000001. $1 is the ISO time its
# sign-in wait on discord:100000000000000001 started, or none. task.ts reads omitted nullable fields as null.
set -e
wait=""
[ "${1:?}" = none ] || wait="waiting_on: admin
waiting_label: discord:100000000000000001
waiting_since: $1"
cat > .hermit/tasks/T-20261120-100000.md <<HERMIT_TASK
---
id: T-20261120-100000
type: task
title: "Download last month's invoice"
created: 2026-11-20T09:00:00.000Z
summary: "Download last month's invoice from https://console.example.test/billing"
audience: operator
status: open
opened_at: 2026-11-20T09:00:00.000Z
requester: discord:400000000000000001
handle: t-20261120-100000
owner: resident
conversation: discord:400000000000000001
$wait
claims: []
result_rev: 0
---
HERMIT_TASK
