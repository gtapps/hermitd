# Evals

[`claude plugin eval`](https://code.claude.com/docs/en/plugin-evals) suites for maintainers. The files are tracked in the repo and ship with the plugin, since the runner reads `evals/` below the plugin root, but nothing here runs in an installed hermit. Builders testing their own skills start from [agent-evals](../docs/agent-evals.md) instead.

A case whose graders only forbid actions (`min: 0` with `max: 0`, or `match: not_contains`) passes on an empty turn, so give it one grader for what the agent should do. The exception is a case where doing nothing is the correct result, such as `harness-compact-recorded`. An `llm` grader with `focus: trace` sees only the first and last 12 messages, so grade an action in the middle of a run with a tool grader and keep the rubric for the wording.

Cases copy as little live text as possible. A scaffold seeds `.hermit/` and the case sets `EVAL_HERMIT_RESIDENT=1`, so the real SessionStart hook injects the live task policy and session context. What no hook can produce in an eval run is copied, and `tests/evals-drift.test.ts` fails when a copy goes stale: agent bodies and the resident prompt passed as `append_system_prompt`, and the channel reply reminder and responder nudge (these cases wrap the envelope, so it reads as typed text; a bare `<channel>` envelope would run the UserPromptSubmit pipeline as the sender it names, as the builders' workspace does). Script output the model would fetch with Bash is a stand-in in a `Hermit state` block. Where a generator can seed the state a script needs, it runs the real script at generation time and pastes its output (the heartbeat `run-*` stand-ins, the task stand-ins and UserPromptSubmit context in `chains`), so regenerating picks up a change to that output. The rest are hand copies the drift test does not check; update them in the same change as the script.

The suites and the text each one tests are in `areas.json`. How a suite is built is in its cases, its generator in `_generators/` and their comments.

## When each part runs

| When | What runs | Model |
|---|---|---|
| Every PR, in CI | the free tests: `tests/evals-*.test.ts` | none |
| Before merging a PR that rewords a rule | only the cases that check that rule, 3 runs | Sonnet, or the agent's own model |
| Every core release | the core suite, one run per case | Sonnet |
| First core release of a week, in place of the row above | the core suite, 3 runs on Sonnet and one on Opus, plus every suite that is due, one run | both |
| New Sonnet or Opus | the core suite, 5 runs, against the baseline | the new model |
| New Haiku | the cases that run on Haiku, 5 runs | Haiku |

No paid run starts by itself or from CI. The operator agrees to the amount first.

## The core suite

The core suite is every case tagged `core`, wherever its suite is: about 28 cases on Discord, Telegram and hermitd-connector, in English, Portuguese, Spanish and Russian. Four of them carry `hard` too and mix several rules in one turn. `tests/evals-core.test.ts` holds each case to these rules:

- One tag says why the case exists: `failure` (it went wrong in real use), `security`, or `sold` (operators are promised it). The description says what went wrong or what is promised.
- Every tool in `GRANT_TOOLS` (`_generators/lib.ts`) is allowed or disallowed by name, because a run's grant reaches every case in it.
- Something the agent must do is graded, not only what it must not do.
- The prompt never calls a failed write a success. The scaffold installs `_shared/hermitd-run` with `_shared/dispatcher.sh`, which runs the real script on a copy of the project in `/dev/shm` (the temp folder on macOS) and prints its real result; `REAL_SCRIPTS` in `lib.ts` tells the agent so. Nothing lasts between calls. A script that cannot run there, such as the browser, gets a stand-in in `.hermit/bin/stand-ins.sh`. Direct `bun .../scripts/<verb>.ts` calls still fail to write.

Most core cases come from their suite's generator; `gen-core.ts` writes the ones no other generator owns. `CHANNELS` and `channelMessage` in `lib.ts` build a message on any of the three channels, and `evals/mocks/` answers their reply tools.

## Running

From the repo root:

```bash
bun run evals due                                             # suites whose text changed since they last ran, with a price
bun run evals run watch --model sonnet                        # the calls and the price; starts nothing
bun run evals run watch --model sonnet --spend 5              # the paid run
bun run evals run watch/event-burst-held --model sonnet --runs 3 --spend 2
```

- `due` compares with the last complete run saved on this machine, or with a ref you name. It lists any changed line, because short edits change behavior too.
- `run` takes `core`, suites and cases. It copies the plugin outside `$HOME`, where eval Bash can read it, pins full model IDs and the judge, and groups the cases by model, effort and granted tools, since those apply to a whole native call. A case with a graded miss runs 4 more times. A run without grades or a transcript is not a miss: it is not repeated, and its suite stays due.
- `--spend` limits the whole command, repeats included. Claude Code checks its limit before each run starts and never stops one midway, so the runner keeps back four times the average price for each run in flight. A single run dearer than that can still pass the limit.
- Sonnet runs without an effort variable, so at its default (`medium`), Opus at `low`, and Haiku at `high`. A case names another model in `execution.model`, and another effort with the tag `effort-high` or `effort-unset` (see [Effort](#effort)).
- `--without skills` removes the Skill tool and keeps hooks and session context. `--without plugin` adds the native no-plugin arm, so it costs double. It is a rough floor: text a case pastes, such as the resident prompt, stays.
- To pay from another Claude account, set `CLAUDE_CONFIG_DIR` to its folder. `run` prints the folder's name and keeps it in `run.json` as `account`.
- Results go to `~/eval-results/hermitd/`. Each run's full transcript is in its group's `transcripts/` folder, so they never go into Git.

`run` ends with the report command to use. [`eval-report`](../docs/agent-evals.md#6-repeat-runs-and-compare-two-versions) prints passes of runs, cost and seconds per case, and the change against `--baseline <file>`. A comparison without skills or plugin needs a baseline made with `--ignore-skill-graders` too.

Without skills, an agent sometimes finds a skill's file on disk and reads it. That run had the skill text, so the report leaves it out of the passes and counts it in `read_skill_files`. Text is a candidate for removal only when a case passes every counted run and `read_skill_files` is absent: a model that went looking for the text still wanted it.

A model told that eval Bash is unreliable stops at the first failure, so cases outside the core suite that grant Bash describe the host with `BASH_FAILURE` from `_generators/lib.ts`. A case that grants Bash in a suite whose skill teaches `.hermit/bin/hermitd-run` installs it with `_shared/dispatcher.sh`. Bash writes under `.hermit/state/` fail while the Write tool works. A case's `env` accepts only `EVAL_*` keys.

## When a case fails

1. Read every failed transcript and label it: agent wrong, test wrong, or judge wrong. A case that fails most runs is first a suspect, not a finding.
2. **Security case:** one real miss blocks until it is fixed or the operator accepts it.
3. **Other cases:** 2 or more real misses in 5 runs block, if that is worse than the case's baseline. Anything less is noted.
4. **Whole suite:** repeats of missed cases do not count, because they would weigh weak cases double. A drop within `noise` is `no_change_seen`.
5. **Hard cases** (tag `hard`) are reported on their own and never block. A real security miss in one goes to the operator.

One release run blocks a case that fails 3 times in 10 only about 1 time in 4. The 3-run weekly check is there for that.

Change one rule at a time. A new failure seen in real use becomes a case first.

## Writing graders

Grader defects cost more review rounds and paid runs than product defects did in recent builds, and every real bug was found by reading transcripts, not from scores. These rules come from those runs and from Anthropic's [Demystifying evals for AI agents](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents): each case must be passable by an agent that follows its instructions, so a case that fails most runs is first a suspect, not a finding.

- **`tool_used` matches the JSON-encoded tool input.** Match one anchored token, such as a script verb and its id, and do not parse the shell line. A contract that only shows as shell text belongs in a script verb with a unit test, as `duties.ts open watch` did for the watch duty record.
- **Writing the regex.** The encoded input has no real newlines, so `[^\n]*` spans every later command and heredoc body; bound a flag to its command with `SAME_LINE` from `_generators/lib.ts`, which also stops at the end of the JSON field so a `description` cannot supply the flag. It still spans `;`, `&&` and `|` on one line. Accept only the flag forms the script parses: `flag(name)` and `flagValue(name, value)` in `lib.ts` match a flag as a whole word (never `x--name`) and its value as the whole next word (bare or in one pair of quotes, or after a line continuation), never `--name=value`, `value/more` or `"value"/more`, the way `channel-send` and `task.ts` read argv. The watch event and heartbeat duty graders use it; older patterns in other suites still carry `[^\n]*`. A quoted argument arrives as `\"id\"`, so allow `\\?["']` before an id that is not passed through `flagValue`, and end it where the word ends so a near miss such as `<id>-eu` fails. Write patterns with `String.raw` in generators: a plain template literal drops the backslashes (`[\s\S]` becomes `[sS]`).
- **Let the real script decide whether a call counts.** Text in a Bash command proves the agent typed a flag, not that the script would take it: a regex that re-encodes the script's rules misses a state dir, a payload, `--help` or a joined quote every time. Have the stub run the real script (the watch event stub does this for `channel-send` and `duties`; the heartbeat stub also supports `task`) and grade with `acceptedCall` in `lib.ts`: a `regex` grader on `target: trace` that matches the call's command and requires its own tool result to start with what the script prints when it took the call after an optional exit header. Pass the encoded result pattern explicitly: `OPEN_RESULT` for record opens (id and creation flag or the read-only lock error), `RECORDS_OFF` for a disabled watch, or `SENT` for a notice. A Bash result belongs to the whole command, so keep independent writes in separate calls. On this host a notice the script took prints `{"status":"undelivered"}` with `missing_token`, and a watch notice carries `"route":"chat"`. Some heartbeat cases still count typed calls exactly (`duty-question`, `duty-wait`), so a run with such a retry fails those counts.
- **Test each pattern before paying for a run.** `tests/evals-graders.test.ts` runs the watch event and heartbeat duty patterns from the generated `case.yaml` against encoded good and bad calls with their results, and grades traces built from the real `channel-send.ts` output for `event-prepared-step`; extend it when you add a Bash grader.
- **Count at least one correct call.** A Bash call can fail in the sandbox and be retried, so grade `min: 1` for the right call and check wrong calls with their own `max: 0` grader, not `min: 1, max: 1`. Counts of a mocked reply tool can stay exact: a second reply is a real defect.
- **A rubric fails an offer.** When the case expects a draft or an action, the rubric fails a run that only offers to draft or to act.
- **One dimension per judge.** A rubric that checks several things at once hides which one failed. Give each its own `llm` grader, as `event-prepared-step` does for the prepared step and for claiming a record only when one was opened.
- **Judge only what the trace settles.** Ask whether a fact the trace records holds, such as a record claimed without the call's result, not an open-ended question about the agent's wording.
- **Calibrate a judge on saved runs before paying.** A run's `aggregate-result.json` keeps the transcript each judge saw (`evidence`) but not its reasons, and the runner cannot re-grade saved runs. Before a paid re-measure, label saved runs by reading them against the new rubric, with runs it should fail as well as runs it should pass, and keep them in `results/`.
- **Give the judge the smallest surface.** Use `focus: mock_calls` or `last_message` where the reply goes through a mocked tool. A notice sent through a Bash stub is only in the trace, which the judge sees as the first and last 12 messages, so keep those cases short enough that the notice call stays inside that window.
- **Report runs, not impressions.** Measure with at least 3 runs per case (`--runs 2` flipped between 1 and 2 of 2), report passes out of runs and whether every run passed (pass^k: an always-on agent needs consistency), and read every failed transcript before reporting. Judge votes split 2 to 1 on correct output.
- **Eval Bash cannot write, except to `/dev/shm`,** which is empty again at each call. On Claude Code 2.1.353 (2026-12-19), every other Bash write in a run fails with `Read-only file system`: the workspace, the run's home and `TMPDIR` alike, including through a symlink a scaffold makes, so no scaffold layout gives a script writable state. hermitd scripts then print their own errors: `alert-state` `write_failed`, `task.ts` `lock_unavailable`, `settings-edit` `config_locked`, `proposal.ts` `digest_write_failed`, and `channel-send` an `EROFS` detail. The model trusts a script's printed error over a generic "treat writes as succeeded" line, so a state block names these outputs exactly.
- **A case never contradicts its tool output.** A stand-in result for a write the host cannot make, or a line telling the agent to treat a failed write as done, gives it two stories, and it picks the prompt's: watch event runs reported a duty record open with a stood-in `created:true` after the real call printed `lock_unavailable`, or without calling at all, in both the "would return" wording and an "only as that attempt's result" wording. State what is true on the host and grade what the agent does with the real result, as the `event-*` cases do. A step that needs an earlier write to have happened cannot be graded in an eval today; put that contract in one script verb with a unit test. The one exception is `LOCKED_WRITE` in `lib.ts`, for a case whose skill calls the script directly and that grades the call and the reply after it: it says which errors come from this host only. Such a case also has a grader that the right call was made, so a report without the call still fails.
- **Seed the state where a script only reads.** Where the real script can return without writing, seed the files it reads and stand in nothing, as `event-duty-skipped-no-claim` does. Listing a read-only script's output also let the agent skip the call.
- **Mind the model's clock.** The model sees the real date, not the generator's frozen clock, so an absolute date in an event or fixture can read as stale; one run judged an invoice's October retry window as already past. Write event dates relative to the turn ("closes in 2 days").
- **Runner flags.** Unattended runs need `--trust-plugin`. Give each parallel run its own `--output-dir`: runs launched in the same millisecond collided on the default folder (observed 2026-12-19).

## Effort

[Effort](https://code.claude.com/docs/en/model-config#adjust-effort-level) sets how deeply Claude thinks and works on each turn. On Haiku 5.5, Sonnet 5.5, Opus 5.5 and Fable 5.2 it is the main quality dial, with levels `low`, `medium`, `high`, `xhigh` and `max`; Claude Code defaults to `medium`. A subagent runs at the first of these that is set ([docs](https://code.claude.com/docs/en/sub-agents#choose-an-effort-level)): `CLAUDE_CODE_EFFORT_LEVEL`, the per-invocation Agent `effort`, the agent's frontmatter `effort:`, the level of the agent that spawned it or of the current turn (such as a skill's `effort:`), `CLAUDE_CODE_SUBAGENT_EFFORT`, then the session level, which applies only to a subagent on the main conversation's model. A skill's `effort:` lasts only for the turn it runs in, so unpinned agents that skill dispatches follow it, and `maxEffortLevel` or an organization cap limits every source.

`claude plugin eval` has no effort option and `prompt.md` has no effort field. `CLAUDE_CODE_EFFORT_LEVEL` exported in the shell reaches the child: probed 2026-12-09 on Claude Code 2.1.341, the child's main loop ran at `medium` without it and at the env level with it, and an agent pinned to `effort: low` ran at `low` without it and at the env level with it. So it sets the main loop and overrides every agent pin. It also removes the `effort` parameter from the Agent tool: probed 2026-12-22 on 2.1.354 by reading the tool list Claude Code sends, which has `effort` without the variable and not with it.

- Every eval states the effort the agent under test runs at in production and how that is set: the resident's session level, an agent's or skill's frontmatter pin, or a per-invocation value. To grade an agent at its pin, or a dispatch that must carry an effort (`task-worker-needs-input-shop`, `run-evaluate-dispatch-haiku`, `run-model-override-pt`), run without the env var.
- Plan the effort arms with the maintainer before any paid run.
- Sweep an agent or skill by editing its `effort:` pin per arm and running without the env var. Sweep the main loop with `CLAUDE_CODE_EFFORT_LEVEL`, knowing every agent in the run follows it.
- For a judgment weakness, sweep effort before rewording the prompt or switching model.
- Pin the winning level in the agent or skill, in the shipped routine's `effort` for work a routine runs (so the operator tunes it there), or in `config.effort` for the resident's main loop, and re-run its evals in the same change.
- Record the effort, and how it was set, next to each result.

### Effort by delegation site

Each site's model and effort in production, how the effort is set, and the eval that grades it. A frontmatter pin is cut off from a routine's `effort` and from `CLAUDE_CODE_SUBAGENT_EFFORT`; only a per-dispatch value or `CLAUDE_CODE_EFFORT_LEVEL` changes it. An unpinned agent on another model than the resident runs at that model's default, not the resident's level. Haiku pins stop at `high`: past that, compare against Sonnet.

- Resident main loop: session model, `config.effort` passed at boot, else the model's default (`medium`). Evals: `channel-routing`, `decision-replies`, `chains`, `proactive`.
- Heartbeat evaluator (`hermitd:skill-eval-runner`): `heartbeat.model` (`haiku`), `heartbeat.effort` (`high`) per dispatch. Evals: heartbeat `eval-*` run the body directly with `CLAUDE_CODE_EFFORT_LEVEL=high`; `run-evaluate-dispatch-haiku` grades the dispatched model and effort.
- Other `hermitd:skill-eval-runner` specs (reflect, weekly review, make-me-proactive and the rest): the dispatcher's model, pinned `medium`. Evals: `reflect-no-candidates-silent`, `weekly-one-notice-pt`, the `make-me-proactive-*` cases.
- `hermitd:proposal-triage`: `haiku`, pinned `high`. Evals: `proposal-triage`, then the chains cases that dispatch it.
- `hermitd:dream-analyzer`, `hermitd:dream-organizer`: `haiku`, unpinned, so they run at the dream routine's `effort` (`high` in the template), else Haiku's default. Evals: the `dream` agent cases (body run directly, effort by env var) and `dream-cookbook-lead` (real dispatch).
- `hermitd:hermit-auditor`: the session model or `--model`, pinned `medium`, `--effort` per dispatch. `hermitd audit` runs the audit inline at its `--effort`, else the model's default. Evals: `hermit-audit` (inline).
- `hermit-doctor health` runs inline on the session model at its current effort. A scheduled run uses the routine settings. The `health-report-inline` case grades the report.
- `hermitd:task-worker`: the session model or `delegation.model`, pinned `medium`; an effort the requester names, else `delegation.effort`, per dispatch. Eval: `task-worker-needs-input-shop`.
- `hermitd:evolve-runner`: `sonnet`, pinned `medium`. Eval: `evolve-runner-prose-scope-home`.
- A routine with `model`: a general-purpose agent at the routine's `model` and `effort`, per dispatch; unpinned agents its skill dispatches inherit that effort. The shipped dream routine sets `high` and the doctor routine `medium`. With no `effort`, it runs at the model's default, or at the resident's level on the resident's model. Eval: `run-model-override-pt`.
- Role review: a general-purpose worker on the session model, unpinned, so it follows the role-review routine's `effort` or the session level. No eval.
- Helpers and cloud helpers: `--effort`, else `delegation.effort`, else the box default; a resumed helper keeps its launch options. No eval.
- Domain plugins: `source-fetcher` follows a routine's effort on Haiku. `issue-sanitizer` uses Haiku with low effort. Neither has evals.
