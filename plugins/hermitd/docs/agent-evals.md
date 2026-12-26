# Testing your agent's customizations with evals

For builders who add skills to an agent and want to prove a skill works before shipping it. Claude Code's [`claude plugin eval`](https://code.claude.com/docs/en/plugin-evals) runs the cases and grades them. On its own, though, an eval run loads only the plugin under test, so your skill runs without hermitd's hooks, the resident prompt or a chat to answer in. `eval-workspace` prepares a folder where your cases run with hermitd loaded beside your skills.

Everything about writing cases, graders, mocks, flags, cost limits and CI is in the [Claude Code eval docs](https://code.claude.com/docs/en/plugin-evals). This page covers only the hermitd part.

## 1. Build the workspace

From the project root:

```bash
.hermit/bin/hermitd-run eval-workspace .hermit
```

It creates `agent-evals/` (pass another folder as the second argument) and prints what it wrote:

- `plugins/hermitd/`: a copy of the installed hermitd.
- `plugins/project/`: your `.claude/skills/`, packaged as a plugin named `project`. Inside eval runs your skills are called `project:<skill>`.
- `plugins/<name>/`: a copy of each plugin you pass with `--plugin <path>`.
- `evals/example-reply/`: an example case, with a scaffold that seeds `.hermit/` and the resident prompt your agent runs (your `.hermit/resident-prompt.md` when you have one).
- `evals/mocks/`: a stand-in reply tool for a chat channel, so cases don't need a real channel.

Commit `evals/`. `plugins/` and `evals/results/` are ignored. Rerun the command after updating hermitd or editing a skill, passing the same `--plugin` paths again: it replaces `plugins/` and never touches a case that already exists. A case loads only the folders on its `plugins` line, so when `plugins/` gains a folder after a case was written (your first skill, a new `--plugin`), add `../../plugins/<name>` to that case. When its output says `"prompt_changed": true`, your resident prompt changed since the example was written; copy the new prompt into your cases' `append_system_prompt`, or delete the example and rerun to get a fresh one.

## 2. Write a case for your skill

For the [weekly client report](build-your-agent.md#weekly-client-report), load the project plugin and exercise `project:client-report` with fictional notes. Check the draft for the completed import and pending sign-off, reject an invented launch date and check that no send tool delivered the draft. In a second case, seed an edited draft and check that its contents survive unchanged. Test the [precheck](routine-authoring.md#weekly-report-precheck) separately in a shell.

Copy `evals/example-reply/` to a new folder, then edit its `case.yaml`:

- Change `name`.
- Change the message inside `<channel ...>` to something your skill should handle.
- Add a grader that checks your skill ran, for example a `tool_used` grader on `Skill` with `input_match: 'project:refund-policy'`, plus any other graders from the Claude Code docs.

Keep the `plugins`, `env` and `append_system_prompt` lines and the `<system-reminder>` block: together they make the run look like a chat message reaching your agent. The copied `scaffold.sh` seeds `.hermit/`; add to it any files your skill reads.

## 3. Run it

```bash
claude plugin eval agent-evals --scaffold --case <name> --runs 1 --max-cost-usd 0.5
```

`--case` picks one case and `--runs 1` runs it once, a cheap first check; without them every case runs three times. See the Claude Code docs for `--model`, the report and the other flags.

## 4. Keep the cases honest and tune against them

Claude Code's built-in `claude-api` skill has eval guides that work on these cases. `claude plugin eval` stays the runner; the guides decide what to check and what to change. Each costs model usage, and the ones that run the suite ask before spending.

- **Check the cases when you add or change them.** Ask Claude whether `agent-evals/evals/` is a trustworthy eval. The skill's eval checklist looks for graders that are too loose or too strict, cases that pass when the agent does nothing, behavior tested in only one direction, and answers the agent can read. A case whose graders only forbid things (`min: 0` with `max: 0`, or `match: not_contains`) passes on an empty turn, so give it one grader for the reply or action it should produce.
- **Write graders that match what the runner sees.** The full rules and their evidence are in [Writing graders](../evals/README.md#writing-graders); the ones that bite most often:
  - A `tool_used` grader's `input_match` runs against the JSON-encoded tool input, where `[^\n]*` spans every later command and a quoted argument arrives as `\"value\"`. Match one distinctive token, such as your script's verb and an id, rather than parsing the shell command.
  - Grade at least one correct call (`min: 1`) and forbid wrong calls in a separate grader. An exact count fails a correct run that retried a call.
  - When the skill should draft or act, the rubric fails a run that only offers to.
  - Eval Bash cannot write anywhere in the run, so a script that saves state prints its own error. Seed the files the script reads when it can answer without writing. Never state a result the host cannot produce or tell the agent to treat a failed write as done: it believes the prompt over its tool and claims work it never did. Say that writes fail with the script's own error, and grade what the agent does with that result.
  - Use at least 3 runs per case and read every failed transcript before trusting a score.
- **Split before you tune.** Tag each case `train` or `heldout` beside a tag for its skill, drawn at random rather than by which cases fail. `--tag` keeps a case that has any of the listed tags, so select one skill by its own tag and read the split from the JSON result.
- **Tune skill wording when a group of cases regresses.** `/claude-api hillclimb` reads only `train` transcripts, proposes one wording change at a time, and keeps it only when `heldout` improves. A pass rate moves by about `1/sqrt(cases × runs)` from noise alone, so a handful of cases at three runs shows only large changes.
- **Draft cases for what nothing covers yet.** `claude plugin eval init` proposes cases and graders in this format, and `/claude-api build-eval` helps pick realistic inputs and a grading method. Keep what you use as `case.yaml` folders under `evals/` and run each once before trusting it.
- **Audit the prompts now and then.** `/claude-api prompt-audit` reports skill and instruction text written for older models, and `/claude-api harness-audit` does the same for your own code that calls the Claude API. Both report and propose a diff without editing. To run one on a schedule, add a routine as in [Plugin checks](routine-authoring.md#plugin-checks), so its findings reach you through the usual proposal path.

## 5. Keep the suite current

Once people use the agent, its suite should follow what goes wrong in real use. Anthropic's [Demystifying evals for AI agents](https://www.anthropic.com/research/demystifying-evals-for-ai-agents) covers taking cases from real failures and turning cases with high pass rates into a regression suite. The rules below help you decide when a problem needs a case and what to do with the case later.

**Decide first whether the problem needs a case.** An eval measures behavior; it does not prevent a mistake.

- A fixed rule, such as a required format or a calculation, belongs in a script with a unit test.
- A limit on what the agent may do belongs in a [permission rule](security.md#seeded-permission-rules) or a hook.
- A preference belongs in the skill's text, or in [`INSTRUCTIONS.md`](how-to-use.md#instructionsmd) when it applies everywhere.
- A judgment call, such as when to ask and when to act, is what an eval is for.

**Then choose what to do with the case.**

- **Add** one for a problem seen in real use when it happened twice or did serious harm, and the agent as it is now fails at least one of three runs. If all three pass, the case does not show the problem yet. Add its opposite too, even if that already passes: if the agent should ask in one situation, cover one where it should not.
- **Edit** one when correct behavior fails it, when it demands one exact sequence of steps although another would do, or when its facts are out of date. If a case never passes, even after a fix, check the case before blaming the agent. The run may not see the rule at all: it does [not load your project's `CLAUDE.md` or memory](https://code.claude.com/docs/en/plugin-evals#how-runs-are-isolated), and the example scaffold does not seed `INSTRUCTIONS.md`.
- **Merge** two that would fail for the same reason and lead to the same fix.
- **Keep** one as a regression check when every attempt passed the last three times you ran the suite and a failure would still matter.
- **Remove** one when the behavior no longer exists, another case covers it, or a tested script, hook or permission rule now blocks every way it could go wrong. Passing every run is not a reason on its own. Say why in the commit.

**Keep private data out.** Write each case with invented names, messages and amounts, and never copy a real conversation into `context.history_file`. `evals/` is committed and reports include the case text. A run you start in a terminal can also [publish its report](https://code.claude.com/docs/en/plugin-evals#html-report) as a private page on claude.ai; pass `--no-publish` to keep it local.

## 6. Repeat runs and compare two versions

An agent that works all day needs to get it right every time, so look at whether every run passed, not only at the average. `eval-report` sums up saved results, from your own suite or any other:

```bash
claude plugin eval agent-evals --scaffold --model <full model ID> --judge-model <judge model ID> --runs 5 --output-dir ~/eval-results/before
.hermit/bin/hermitd-run eval-report ~/eval-results/before > before.json
```

For each case it prints passes of runs, `all_passed`, and the cost and seconds per run. It reads files only, starts no run, and prints no prompt or reply text.

To compare, change your skill, prompt or model, run the same cases into another folder with the same judge, effort and number of runs, and pass the first report:

```bash
.hermit/bin/hermitd-run eval-report ~/eval-results/after --baseline before.json
```

- `change` is in percentage points over the cases both reports have, per suite and in `total`. `noise` is how far chance alone moves it at that number of runs.
- `verdict` is `worse` or `better` only when the change is larger than the noise, else `no_change_seen`. That does not prove the versions are equal: 10 cases with 5 runs each show only large drops.
- `meta.baseline` shows the judge, efforts and versions behind the first report, so you can see what else changed.
- Read the cases that missed in either report, whatever the verdict says.
- If you repeat only the cases that failed, save them in a folder whose name starts with `rerun` inside the results folder. They then count for those cases and not for the suite.
- `sonnet` is compared with `sonnet` whatever the version, so a baseline from the old model works for the new one. One report cannot mix two versions of a model.

## What differs from a live agent

- The run loads hermitd's real hooks, including the one that injects the session context, and the resident prompt. The chat context a live message would get (which tool to reply with) is a copy pasted into the prompt, because hermitd drops a bare chat message that does not come from a real channel.
- Mods and other installed plugins are not loaded, and the scaffold seeds a minimal `.hermit/`.
- On a Docker install, eval Bash calls fail inside the agent's container: Claude Code's eval sandbox cannot start under the container's protections (`bwrap: Can't mount proc` or `No permissions to create new namespace`); see [Bash Sandbox](security.md#bash-sandbox). In the container, a case that needs a command can state the command's result, then grade both that the skill issued it (`tool_used`) and what it did with the result. Run cases that must execute the real command on the host, from a terminal in the project folder with Claude Code signed in, or in CI as the Claude Code eval docs describe. If a case grants Bash to run hermitd scripts and they cannot be read, build the workspace outside your home folder.
- Every run spends model usage, about $0.12 per run on Sonnet at low effort for a one-skill case.

Checked with Claude Code 2.1.346.
