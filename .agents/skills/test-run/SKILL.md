---
name: test-run
description: Run plugin test suites in this monorepo and report a concise pass/fail summary. Optional plugin slug arg; without arg, runs all plugins under plugins/.
disable-model-invocation: true
---
# Test Run

Run plugin test suites and report a concise summary. Operates on a single plugin when given a slug; otherwise loops every plugin in `plugins/`.

## Usage

`/test-run` — run tests for every plugin in `plugins/` and report a per-plugin summary plus an overall PASS/FAIL.

`/test-run <plugin-slug>` — run tests for just that plugin.

Examples:
- `/test-run hermitd`
- `/test-run hermitd-homeassistant`

## Steps

### 0. Resolve target slugs

- With a slug arg, validate `plugins/<slug>/.claude-plugin/plugin.json` exists. If not, abort with: `Plugin 'plugins/<slug>/' not found. Available: <comma-separated slugs>.`

### 1. Run the suite

From the repo root, run `bun run test` (every suite, one at a time, then root) or `bun run test <slug>`. The runner owns each suite's working directory, flags and timeout. Both are unfiltered runs that can wait for a host test slot and outlast the Bash tool's foreground timeout, so start them with `run_in_background` from the main session, not from a subagent, and wait for the completion notice.

Capture the output. A single suite prints its own summary line; a full run prints one PASS/FAIL row per suite and the last 20 log lines of each failure.

### 2. Report

Per-plugin block:

```
=== <slug> ===
Hook tests:     X passed, Y failed         (bash convention only)
Contract tests: X passed, Y failed         (bash convention only)
Script tests:   X passed, Y failed         (bash convention only)
Bun tests:      X passed, Y failed         (bun convention only)
Plugin result:  PASS / FAIL / SKIP
```

Final overall line:

```
Overall: PASS / FAIL  (<n> passed, <m> failed, <k> skipped across <p> plugins)
```

If any test failed, include the failure details below the summary so the developer can act on them immediately.
