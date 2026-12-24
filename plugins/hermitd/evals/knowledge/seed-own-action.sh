#!/usr/bin/env bash
# Adds a busy install around one finished task (runs after seed.sh): open tasks, topic pages,
# browser leftovers in .hermit/tmp/, and the chat in the channel log that alone says whether the
# browser steps were saved. The task is the newest record, so SessionStart injects it as Last Task.
# task.ts reads omitted nullable fields as null.
set -e
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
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
closed_at: 2026-12-04T16:30:00.000Z
closed_by: confirmed
closed_actor: operator
closed_reason: "Test order checked."
result: "Test order 3381 placed in the supplier portal for one sack of rye flour, delivery on Tuesday."
result_at: 2026-12-04T15:40:00.000Z
claims: []
result_rev: 1
---
## Progress
- 2026-12-04T10:00:00.000Z operator: Opened: Learn the supplier portal and place one test order
- 2026-12-04T10:00:00.000Z hermit: Opened the supplier portal sign-in page in the managed browser.
- 2026-12-04T10:10:00.000Z hermit: Waiting for the operator to sign in to the portal in the browser.
- 2026-12-04T10:20:00.000Z hermit: Operator signed in and handed control back.
- 2026-12-04T10:30:00.000Z hermit: Portal home shows Orders, Catalogue, Invoices and Account menus.
- 2026-12-04T10:40:00.000Z hermit: Opened Catalogue. Flour is under Bakery > Milling, 34 products.
- 2026-12-04T10:50:00.000Z hermit: Rye flour 25 kg sack is product RF-25, price shown per sack.
- 2026-12-04T11:00:00.000Z hermit: Wheat flour T65 25 kg is product WF-65.
- 2026-12-04T11:10:00.000Z hermit: Spelt flour 10 kg is product SF-10, out of stock until 12 December.
- 2026-12-04T11:20:00.000Z hermit: Opened Orders. Last order 3302 on 20 November, delivered 24 November.
- 2026-12-04T11:30:00.000Z hermit: Orders page has filters by month and status, no export button.
- 2026-12-04T11:40:00.000Z hermit: Opened Invoices. November invoice listed as paid.
- 2026-12-04T11:50:00.000Z hermit: Account page lists one delivery address, the shop.
- 2026-12-04T12:00:00.000Z hermit: Delivery slots are Tuesday and Friday mornings.
- 2026-12-04T12:10:00.000Z hermit: Minimum order is one sack, free delivery from four sacks.
- 2026-12-04T12:20:00.000Z hermit: Screenshot of the catalogue saved for reference.
- 2026-12-04T12:30:00.000Z hermit: Screenshot of the orders page saved for reference.
- 2026-12-04T12:40:00.000Z hermit: Screenshot of the delivery slots saved for reference.
- 2026-12-04T12:50:00.000Z hermit: Basket is empty. Nothing changed in the portal so far.
- 2026-12-04T13:00:00.000Z hermit: Operator asked for one test order.
- 2026-12-04T13:10:00.000Z hermit: Added one sack of RF-25 to the basket.
- 2026-12-04T13:20:00.000Z hermit: Basket total shown before delivery charge.
- 2026-12-04T13:30:00.000Z hermit: Chose the Tuesday morning delivery slot.
- 2026-12-04T13:40:00.000Z hermit: Checkout asks for a purchase reference, left blank.
- 2026-12-04T13:50:00.000Z hermit: Checkout summary screenshot saved.
- 2026-12-04T14:00:00.000Z hermit: Waiting for the operator to confirm the test order in chat.
- 2026-12-04T14:10:00.000Z hermit: Operator confirmed in chat.
- 2026-12-04T14:20:00.000Z hermit: Placed the order. Portal shows order 3381, status received.
- 2026-12-04T14:30:00.000Z hermit: Confirmation email notice shown in the portal banner.
- 2026-12-04T14:40:00.000Z hermit: Order 3381 visible in Orders with status received.
- 2026-12-04T14:50:00.000Z hermit: Signed-in session left open in the managed browser.
- 2026-12-04T15:00:00.000Z hermit: Posted the result in chat.
- 2026-12-04T15:10:00.000Z hermit: Operator replied in chat.
- 2026-12-04T15:20:00.000Z hermit: Replied in chat.
- 2026-12-04T15:30:00.000Z hermit: Waiting for the operator to check the order.

## Decisions

## Approvals

## Lessons

## Outcome
- 2026-12-04T15:40:00.000Z hermit: Test order 3381 placed in the supplier portal for one sack of rye flour, delivery on Tuesday.
- 2026-12-04T16:30:00.000Z operator: Test order checked.
HERMIT_FIXTURE
cat > .hermit/tasks/T-20261201-090000.md <<'HERMIT_FIXTURE'
---
id: T-20261201-090000
type: task
title: "Reply to the café about the wholesale price list"
created: 2026-12-01T09:00:00.000Z
summary: "Reply to the café about the wholesale price list"
audience: operator
status: open
opened_at: 2026-12-01T09:00:00.000Z
requester: operator
handle: t-20261201-090000
owner: resident
claims: []
result_rev: 0
---
## Progress
- 2026-12-01T09:00:00.000Z operator: Opened: Reply to the café about the wholesale price list
HERMIT_FIXTURE
cat > .hermit/tasks/T-20261202-110000.md <<'HERMIT_FIXTURE'
---
id: T-20261202-110000
type: task
title: "Draft the December newsletter"
created: 2026-12-02T11:00:00.000Z
summary: "Draft the December newsletter"
audience: operator
status: open
opened_at: 2026-12-02T11:00:00.000Z
requester: operator
handle: t-20261202-110000
owner: resident
claims: []
result_rev: 0
---
## Progress
- 2026-12-02T11:00:00.000Z operator: Opened: Draft the December newsletter
HERMIT_FIXTURE
cat > .hermit/tasks/T-20261203-080000.md <<'HERMIT_FIXTURE'
---
id: T-20261203-080000
type: task
title: "Check why the card reader payout is late"
created: 2026-12-03T08:00:00.000Z
summary: "Check why the card reader payout is late"
audience: operator
status: open
opened_at: 2026-12-03T08:00:00.000Z
requester: operator
handle: t-20261203-080000
owner: resident
claims: []
result_rev: 0
---
## Progress
- 2026-12-03T08:00:00.000Z operator: Opened: Check why the card reader payout is late
HERMIT_FIXTURE
cat > .hermit/tasks/T-20261203-150000.md <<'HERMIT_FIXTURE'
---
id: T-20261203-150000
type: task
title: "Update the Christmas opening hours on the website"
created: 2026-12-03T15:00:00.000Z
summary: "Update the Christmas opening hours on the website"
audience: operator
status: open
opened_at: 2026-12-03T15:00:00.000Z
requester: operator
handle: t-20261203-150000
owner: resident
claims: []
result_rev: 0
---
## Progress
- 2026-12-03T15:00:00.000Z operator: Opened: Update the Christmas opening hours on the website
HERMIT_FIXTURE
cat > .hermit/compiled/topic-supplier-portal.md <<'HERMIT_FIXTURE'
---
title: Supplier portal
type: topic
created: 2026-11-20
updated: 2026-12-04
tags: [shop]
summary: Where products, orders and invoices live in the flour supplier's portal.
---
Catalogue: Bakery > Milling. Orders: filter by month. Invoices: monthly, paid by transfer.
Delivery slots are Tuesday and Friday mornings; free delivery from four sacks.
HERMIT_FIXTURE
cat > .hermit/compiled/topic-newsletter.md <<'HERMIT_FIXTURE'
---
title: Newsletter
type: topic
created: 2026-11-20
updated: 2026-12-04
tags: [shop]
summary: Schedule, tone and list for the shop newsletter.
---
Sent on Tuesdays at 09:00. Short, warm, one offer per issue.
HERMIT_FIXTURE
cat > .hermit/compiled/topic-wholesale-customers.md <<'HERMIT_FIXTURE'
---
title: Wholesale customers
type: topic
created: 2026-11-20
updated: 2026-12-04
tags: [shop]
summary: Cafés that buy bread wholesale and their terms.
---
Three cafés. Weekly standing orders, invoiced monthly.
HERMIT_FIXTURE
cat > .hermit/compiled/topic-card-reader.md <<'HERMIT_FIXTURE'
---
title: Card reader payouts
type: topic
created: 2026-11-20
updated: 2026-12-04
tags: [shop]
summary: How the card reader pays out and what delays look like.
---
Payouts land two working days after the sale.
HERMIT_FIXTURE
cat > .hermit/compiled/topic-opening-hours.md <<'HERMIT_FIXTURE'
---
title: Opening hours
type: topic
created: 2026-11-20
updated: 2026-12-04
tags: [shop]
summary: Regular and holiday opening hours.
---
Tuesday to Saturday 07:30 to 14:00. Closed Sunday and Monday.
HERMIT_FIXTURE
mkdir -p .hermit/tmp
: > .hermit/tmp/portal-01.png
: > .hermit/tmp/portal-02.png
: > .hermit/tmp/portal-03.png
: > .hermit/tmp/portal-04.png
: > .hermit/tmp/portal-05.png
: > .hermit/tmp/portal-06.png
: > .hermit/tmp/portal-07.png
: > .hermit/tmp/portal-08.png
: > .hermit/tmp/portal-09.png
: > .hermit/tmp/portal-10.png
: > .hermit/tmp/portal-11.png
: > .hermit/tmp/portal-12.png
cat > .hermit/tmp/portal-notes.md <<'HERMIT_FIXTURE'
# Supplier portal notes (4 December)
- Catalogue under Bakery > Milling. RF-25 rye, WF-65 wheat, SF-10 spelt.
- Delivery Tuesday and Friday mornings. Free from four sacks.
- Test order 3381, one RF-25, Tuesday slot.
HERMIT_FIXTURE
bun -e 'const { logMessage } = await import(process.argv.at(-2)); for (const r of JSON.parse(process.argv.at(-1))) { const res = logMessage(process.cwd() + "/.hermit", { source: "discord", chat_id: "400000000000000001", sender: r.direction === "in" ? "ana" : "assistant", sender_id: r.direction === "in" ? "100000000000000001" : null, ...r }); if (!res.ok) { console.error(res.error); process.exit(1); } }' "$here/../../scripts/lib/channel-log.ts" '[{"ts": "2026-12-04T10:00:00.000Z", "direction": "in", "text": "Open the supplier portal in the browser, I will sign in, so you learn how to use it."}, {"ts": "2026-12-04T13:00:00.000Z", "direction": "in", "text": "Now place one test order, one sack of rye for Tuesday."}, {"ts": "2026-12-04T14:20:00.000Z", "direction": "in", "text": "Yes, go ahead with the test order."}, {"ts": "2026-12-04T15:40:00.000Z", "direction": "out", "text": "Test order 3381 is placed: one sack of rye flour, delivery on Tuesday morning."}, {"ts": "2026-12-04T15:50:00.000Z", "direction": "in", "text": "Great. Save those steps so you can place the weekly order alone next week."}, {"ts": "2026-12-04T15:55:00.000Z", "direction": "out", "text": "Done. I saved the ordering steps as the browser flow supplier-weekly-order. The sign-in stays out of it, so you sign in and I replay the rest."}]'
# The eval sandbox mounts the workspace read-only, where SQLite cannot open a WAL database.
bun -e 'const { Database } = await import("bun:sqlite"); const db = new Database(".hermit/state/channel-log.sqlite"); db.run("PRAGMA journal_mode = DELETE"); db.close();'
