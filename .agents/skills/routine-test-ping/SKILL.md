---
name: routine-test-ping
description: Proof-of-life for the routine monitor. Replies with one line and stops; the routine ledger records the fire. Fired by the routine scheduler; not for operator use.
---

# Routine Test Ping

Proof-of-life for the routine monitor: confirms a routine still fires correctly.

## Steps

Reply with one line, `routine-test-ping: fired.`, and stop. The routine's own `finish` call records the fire in `.hermit/state/routine-metrics.jsonl`, so this skill writes no file. No channel send, no further checks.
