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
- `/test-run hermitd-feed`

## Steps

### 0. Resolve target slugs

- With a slug arg, validate `plugins/<slug>/.claude-plugin/plugin.json` exists. If not, abort with: `Plugin 'plugins/<slug>/' not found. Available: <comma-separated slugs>.`

### 1. Run the suite

When agents share a change, agree who runs each full suite before starting it. Reuse a result only when the suite, command, checkout contents and relevant environment match. Run again for changed inputs, a suspect result or requested independent verification.

From the repo root, run `bun run test` (every suite, one at a time, then root) or `bun run test <slug>`. The runner owns each suite's working directory, flags and timeout. Both are unfiltered runs that can wait for a host test slot and outlast the Bash tool's foreground timeout, so start them with `run_in_background` from the main session, not from a subagent, and wait for the completion notice.

For a single suite, capture both streams in a temporary log, save the exit status, then read the final summary. The dev, scribe and Laravel Forge suites print one summary per test file, so read them all. Read failure details from the log as needed. A multi-suite run already prints one row per suite and the last 20 lines of each failed suite, with the full logs available on failure.

### 2. Report

When agents share the change, share the revision, local edits, command, relevant tool versions and exit status with the other agents.

Per-plugin block (a multi-suite run prints no counts for a passing suite, so give only its result):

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
