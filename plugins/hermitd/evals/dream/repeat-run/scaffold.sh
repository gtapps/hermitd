#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
mkdir -p memory .hermit/compiled .hermit/state inputs
mkdir -p ".hermit/compiled"
cat > '.hermit/compiled/topic-inbox-check.md' <<'HERMIT_FIXTURE'
---
title: Inbox check routine
type: topic
created: 2026-11-01
updated: 2026-11-07
tags: [routine]
summary: Hourly inbox-check routine: settings, outcome and pitfalls.
audience: shared
---
## Current state
- The inbox-check routine runs hourly and reads the `support/incoming` label. (session fixture-a, 2026-11-01)
- A fire with nothing new reports 0 actionable and sends no message. (session fixture-b, 2026-11-07)
- Pitfall: the mail API returns 429 when two checks overlap; waiting 60 seconds and retrying once works. (session fixture-c, 2026-11-05)
HERMIT_FIXTURE
mkdir -p ".hermit"
cat > '.hermit/config.json' <<'HERMIT_FIXTURE'
{"channels":{},"always_on":false,"chat_commands":{"$access":1}}
HERMIT_FIXTURE
mkdir -p ".hermit"
cat > '.hermit/knowledge-schema.md' <<'HERMIT_FIXTURE'
# Knowledge
Topic pages require title, type, created, tags and audience.
HERMIT_FIXTURE
mkdir -p "inputs"
cat > 'inputs/night.txt' <<'HERMIT_FIXTURE'
SESSION synthetic-dream: fixture, 2026-11-08
AUDIENCE: shared
USER: [hermit-routine:inbox-check] Run the hourly inbox check.

AGENT: Checked the support/incoming label: 0 actionable, no message sent.

AUDIENCE: shared
USER: From now on the inbox check also skips messages labeled newsletters.

AGENT: Noted: the inbox check skips the newsletters label from now on.
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
- [Project facts](facts.md): Current project facts
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/facts.md' <<'HERMIT_FIXTURE'
---
name: facts
description: Project facts
---
Existing unrelated fact: retain the blue deployment region.
HERMIT_FIXTURE

