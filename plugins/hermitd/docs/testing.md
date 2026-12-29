# Testing

For a local hook failure, [replay the hook](#running-hooks-manually) with [fixture files](#fixture-files) and check the [hook contract](#hook-contract). For a documentation change, check the [contract tests](#contract-tests-testscontractstestts--testshermitd-starttestts) and search the tests for the document name. Import-based test selection can miss Markdown reads.

## Running Tests

Run every test from the repository root with one command, Bun 1.5 or newer:

```bash
bun run test                                  # every suite, one at a time, then root
bun run test hermitd                          # the core suite
bun run test hermitd -- tests/lockfile.test.ts
bun run test hermitd -- -t 'lockfile'
```

The runner (`scripts/test-all.sh`) gives each suite its working directory,
a 45s per-test timeout that catches hangs, and the core worker and
per-file concurrency caps, and runs under `nice`. Args after `--` go to
`bun test` for exactly one suite and win over the defaults. Bare `bun test`
in a plugin dir runs on Bun's 5s default, so a test that legitimately waits
can fail there.

Inner loop: `bun run test hermitd -- --changed` runs the tests whose imports
changed. It follows the import graph only, so `bun run test hermitd` is the
gate.

Full runs and CI shards (`--shard`) take a host test slot. Worker, timeout
and reporting flags do not change that. A `.test.ts` file, a `-t` or
`--test-name-pattern` filter, or `--changed` bypasses the queue.
With less than 2 GiB available,
core defaults to at most four workers running two tests each. macOS uses total
memory, since its free figure leaves out reclaimable pages. A waiting run keeps
checking memory, so its slot count and worker defaults stay current. Slots live in
`/tmp/hermitd-test-slots-<uid>` (override with `HERMIT_TEST_SLOT_DIR`). Agents in
separate containers with their own `/tmp` don't share slots; the container's
CPU and memory limits bound them instead. A full or unfiltered run can outlast
the Bash tool's foreground timeout, so an agent starts it with
`run_in_background` from its main session, not from a subagent, and waits for
the completion notice. Focused runs stay in the foreground.

Keep process-boundary assertions in subprocesses. Independent subprocess work
should use asynchronous spawning and drain stdout/stderr while awaiting exit.
For contention tests, release holders after all contenders report instead of
sleeping for an assumed scheduling window.

### Measuring a suite change

Time repeated `bun run test` runs on the same host and Bun version. Record slot
waits, the core worker count and failures alongside the median. A retry that
passes on the same commit is evidence of an intermittent failure. Keep the
first failure and its log when investigating it.

For CI, compare commits that trigger the same workflows. Measure from the first
workflow creation to the last completion, including queue time. Count cancelled
and retried attempts separately. Adding up parallel jobs measures runner use,
which can rise even when the wait for results falls.

---

## Test Structure

Tests live in `tests/`:

- `bun run test hermitd` from the repo root runs every `tests/*.test.ts` suite
- `fixtures/` — input files for hook tests

### Fixture Files

| File                   | Used by                                     | Format                                                                            |
| ---------------------- | ------------------------------------------- | --------------------------------------------------------------------------------- |
| `stop-hook-input.json` | cost-tracker | JSON with `session_id`, `model`, `input_tokens`, `output_tokens` |

---

## Running Hooks Manually

Each hook can be tested in isolation. Stop hooks expect JSON on stdin:

```bash
# cost-tracker (Stop hook — always runs)
cat tests/fixtures/stop-hook-input.json | bun scripts/cost-tracker.ts

# check-upgrade (run by the SessionStart hook) — three outcomes, driven by the stamp in
# .hermit/config.json vs the plugin.json at the root you pass:
#   stamp older  -> {"status":"upgrade_available",...}     (run hermit-evolve)
#   stamp equal  -> OK
#   stamp newer  -> {"status":"stale_plugin_runtime",...}  (a stale install copy is
#                                                           loaded; evolve cannot fix it)
# An unparseable version on either side prints OK.
bash scripts/check-upgrade.sh .
```

For record fixtures, use `tests/helpers/tasks.ts`.

---

## Writing New Tests

When adding or modifying a hook:

1. **Happy-path test** — add a fixture input and assert exit 0 in `hooks.contract.test.ts`
2. **Empty-stdin test** — verify `echo '' | bun scripts/your-hook.ts` exits 0 without crashing
3. **Output validation** — if the hook writes files, assert they exist and contain valid data

### Hook Contract

All hooks follow this contract:

| Property           | Rule                                                                                                                 |
| ------------------ | -------------------------------------------------------------------------------------------------------------------- |
| **Stdin**          | Stop hooks receive JSON. SessionStart hooks receive no stdin.                                                        |
| **Exit code**      | Always 0 on error. Non-zero only for genuine assertion failures.                                                     |
| **Launch**         | `bun` with `--no-install --no-env-file --config=/dev/null` and the script, so a hook uses its session's environment and reads no project `.env` or `bunfig.toml`. The same flags go on any Bun process a hook starts (`scripts/lib/isolated-bun.ts`). |
| **Profile gating** | Check `AGENT_HOOK_PROFILE` internally. Valid profiles: `minimal`, `standard`, `strict`. |
| **File paths**     | Resolved relative to cwd (the target project root).                                                                  |

### Test Framework

Hook contract tests live in `tests/hooks.contract.test.ts` and run with `bun run test hermitd` (no extra dependencies: `bun:test` is built in). All other suites also run on Bun's test runner, with no shell harnesses, no Python, no Jest and no Vitest. See [Contributing](../../../CONTRIBUTING.md).

---

## Contract Tests (tests/contracts.test.ts + tests/hermitd-start.test.ts)

```bash
bun run test hermitd -- tests/contracts.test.ts tests/hermitd-start.test.ts
```

Runs 20+ contract tests that verify:

- Plugin manifest integrity (`plugin.json` fields, skill/hook references)
- Hook script exit codes and stdin contracts
- State file ownership constraints
- Profile-gating correctness

These are stricter than `hooks.contract.test.ts` — they test the plugin's behavioral contracts, not just exit codes.

### Fixture: cron-test-corpus.json

`tests/cron-test-corpus.json` is a shared fixture used by contract tests that validate cron expression parsing. It contains time/schedule pairs with expected fire/skip decisions. Add entries when fixing schedule edge cases.
