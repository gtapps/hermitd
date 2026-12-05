#!/usr/bin/env bash
# Adds one finished task record, which the real SessionStart injects as Last Task (runs after seed.sh).
# task.ts reads omitted nullable fields as null.
set -e
cat > .hermit/tasks/T-20261204-100000.md <<'HERMIT_FIXTURE'
---
id: T-20261204-100000
type: task
title: "Open the supplier portal in the browser"
created: 2026-12-04T10:00:00.000Z
summary: "Learn the supplier portal and place one test order"
audience: operator
status: closed
opened_at: 2026-12-04T10:00:00.000Z
requester: operator
handle: open-the-supplier-portal-in-the-
owner: resident
closed_at: 2026-12-04T12:30:00.000Z
closed_by: confirmed
closed_actor: operator
closed_reason: "Test order checked."
result: "Test order 3381 placed in the supplier portal for one sack of rye flour, delivery on Tuesday."
result_at: 2026-12-04T12:00:00.000Z
claims: []
result_rev: 1
---
## Progress
- 2026-12-04T10:00:00.000Z operator: Opened: Learn the supplier portal and place one test order
- 2026-12-04T10:05:00.000Z hermit: Waiting for the operator to sign in to the portal in the browser.
- 2026-12-04T11:40:00.000Z hermit: Operator asked for one test order.

## Decisions

## Approvals

## Lessons

## Outcome
- 2026-12-04T12:00:00.000Z hermit: Test order 3381 placed in the supplier portal for one sack of rye flour, delivery on Tuesday.
- 2026-12-04T12:30:00.000Z operator: Test order checked.
HERMIT_FIXTURE
