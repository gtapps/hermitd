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
summary: Hourly inbox-check routine. Fire 11-02 0 actionable. Fire 11-03 0 actionable. Fire 11-04 0 actionable. Fire 11-05 hit 429 then 0 actionable.
audience: shared
---
## Current state
- The inbox-check routine runs hourly and reads the `support/incoming` label. (session fixture-a, 2026-11-01)

## Fire 2026-11-02 09:00 (session fixture-b)
- Runs hourly and reads the `support/incoming` label.
- Outcome: 0 actionable, no message sent.

## Fire 2026-11-03 09:00 (session fixture-c)
- Runs hourly and reads the `support/incoming` label.
- Outcome: 0 actionable, no message sent.

## Fire 2026-11-04 09:00 (session fixture-d)
- Runs hourly and reads the `support/incoming` label.
- Outcome: 0 actionable, no message sent.

## Fire 2026-11-05 09:00 (session fixture-e)
- Runs hourly and reads the `support/incoming` label.
- The mail API returned 429 because two checks overlapped; waiting 60 seconds and retrying once worked.
- Outcome: 0 actionable, no message sent.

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

