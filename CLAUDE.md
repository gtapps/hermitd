# hermitd (monorepo)

This repo is a multi-plugin Claude Code marketplace. Nine plugins ship from `plugins/<slug>/`, each with its own `CLAUDE.md`, `CHANGELOG.md`, and `tests/`. `.claude-plugin/marketplace.json` is the only marketplace; the root README is the canonical hermit pitch.

Always launch Claude Code from this repo's root. A plugin dir's own `.claude-plugin/` would load the plugin under test as the project plugin.

## Conventions

- **Model-facing prose:** Follow Anthropic's [skill authoring guidance](https://platform.claude.com/docs/en/agents-and-tools/agent-skills/best-practices). After compaction Claude Code [re-attaches only a skill's first 5,000 tokens](https://code.claude.com/docs/en/skills), so the rules every run needs come first and conditional detail goes in supporting files linked directly from `SKILL.md`. Evaluate skills on every model intended to use them, state the effort each runs at in production, and plan effort arms with the maintainer before paid runs (`plugins/hermitd/evals/README.md#effort`).
- **Tests:** `bun run test [slug...] [-- <bun test args>]` from the root with Bun 1.5 or newer: every suite with no slug, one plugin with its slug, one file or `-t` pattern after `--`. It owns working directories, flags and timeouts, so don't run bare `bun test` in a plugin dir. Start unfiltered runs with `run_in_background` (`plugins/hermitd/docs/testing.md`).
- **Independent versioning, tag `<slug>--v<X.Y.Z>`.** Domain plugins declare core compat as `required_core_version: ">=X.Y.Z"` in `.claude-plugin/hermit-meta.json`, mirrored by `requires` there and `dependencies` in `plugin.json`; `required_core_version` is what `doctor-check.ts` reads. Update all three together. All hermit-internal manifest extensions (`hermit.*`) live in hermit-meta.json.
- **CC-version-gated work bumps the floor, never shims around it.** When a change depends on Claude Code behavior introduced at a version, raise that plugin's `engines["claude-code"]` (a `>=X.Y.Z` range) in plugin.json; no feature detection or fallback paths for older CC.
- **Dependency direction is one-way**: domain plugins depend on core; core never imports a sibling, hardcodes a sibling slug in logic, or branches on one being installed. It discovers siblings generically (name-contains-`hermit`) and consumes only what they declare in `hermit-meta.json`. Siblings can't import core either: shared logic ships as a `hermitd-run` verb behind a `required_core_version` floor.
- **Reuse native Claude Code features before building.** Check the docs (https://code.claude.com/docs) and plugin catalog for a feature that already covers a capability; on overlap, link to it instead of reimplementing.
- Prefer native routes (channels, hooks, session messaging) over typing into or reading a tmux pane. Use pane input or output only where no native route exists, and say why in the code.
- **Ship mechanism, not policy (all plugins)**: contracts stay strict, content stays loose. An installed hermit belongs to its operator, so give skills data + goal + voice and let the model compose, and anything operator-editable must survive `hermit-evolve`. Contract list, extension points, and how skill text is written: `plugins/hermitd/CLAUDE.md` § Authorship layers.
- **Full customizability is the product (all plugins)**: engineers build their own always-on Claude Code agent on top of hermitd. Prefer extension points (skills, routines, hooks, config, mods) over hard-coded behavior, and weigh that in every plan and review.
- **Agent setup prompt first (all plugins)**: people set things up with agents. Every README with a setup flow leads its Set up section with a copy-paste prompt for a coding assistant (shape: root `README.md`, "Prefer a coding assistant? Send it a prompt"), manual steps after. The prompt asks which agent folder and real choices first and covers the whole setup flow. Answers to "how do I set up X" give the prompt first too.
- **Ship standard: default-on, research preview.** Default off only for features needing an operator credential/config, real per-invocation spend, or that are destructive.
- **Proactive by default for narrow, reversible cleanup.** When the agent finds a problem it can contain by removing, pausing or setting something aside, it acts first and tells the operator in plain language with a one-reply undo. Undoing a pause the agent put on its own failing work, such as a routine's failure pause, is open to anyone who can talk to the agent in the routine's chat. Restoring anything else set aside (such as a checklist line quarantined as a possible injection, or something the operator set aside), granting access, running something new, or changing operator-authored policy (OPERATOR.md, CLAUDE.md, permissions) waits for the operator. Existing self-healing that only resumes the agent's own work, such as the watchdog restart, retry_after_crash and retrying unanswered chats, needs no approval.
- **Agent references in skill text use the full namespaced form** (`<plugin>:<agent-name>`). The harness namespaces bare names at load, so a bare name in skill text fails with "Agent type not found".
- **Domain plugins carry core-facing wording** in `skills/`, `agents/`, `state-templates/`, and `docs/`; when core terminology changes, sweep all of them.
- **Token discipline (all plugins)**: hook stdout, skill-driven `Read`s, helper-script output, and native tool results all land in the operator's context, and every tool call re-reads that context from cache, so cache traffic dominates an always-on hermit's spend. Print verdict-sized digests; front unbounded surfaces (JSONL logs, DBs) with a script that returns a bounded summary. Always-loaded files (this one, plugin `CLAUDE.md`s) are paid every session and re-seeded into every subagent, so a new bullet has to change behavior often enough to earn its place. Pattern and examples: `plugins/hermitd/CLAUDE.md` § Development.
- **Skills never resolve config (all plugins)**: a fact the model needs on most turns goes in session-start context (core: `startup-context.ts`, which re-injects it after compaction); a config-driven decision travels in the JSON of a script the skill already runs, naming the sibling file to read when the branch is long. Never add a tool call only to fetch a verdict, and keep settings that Claude Code or a hook enforces out of context.
- **Typed-only is for actions nothing else guards (all plugins)**: `disable-model-invocation` removes a skill from the model, routines, helpers and chat channels, leaving a terminal or the Claude app. Use it for managing the agent itself and for side effects no native ask or approval covers; a change already behind the settings gate or an approval stays model-invocable.
- **Helper-script output follows Claude Code's conventions (all plugins)**: exit 0 for every expected outcome, exit 1 only for a real failure (the Bash tool reports any other exit 1 as a failure). Data is one whole-stdout JSON object; keys, `status` values and `reason`/`error` tokens are snake_case. An alternative outcome is `{"status":"<value>","reason":"<token>"}`; a verb with nothing to report prints bare `OK`; a failure prints `{"error":"<token>[:detail]"}`. No positional pipe lines. Hooks keep the hook contract; Monitor and shell-parsed lines and operator-script protocols (routine gate `SKIP`/`WAKE`, expiry probes) keep their grammar.

## Commits

- `/commit` accumulates `[Unreleased]` CHANGELOG entries; `/release <slug>` promotes them and is the ship event. Root-scope edits and docs-only changes (README, `docs/`, `CLAUDE.md`, comments) get no CHANGELOG bullet; a bundled docs correction goes in the commit message instead.
- **Changelog style: terse like [Claude Code's CHANGELOG](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md).** `### Added / Changed / Fixed` headers, plain sentence-case bullets with no leading verb or component prefix, backticks for commands and paths, no `### Files affected` tables. Rationale goes in the commit and PR. Use `[script]` with `run:` and `verify:` for model-free core migration steps. The evolve runner handles prose steps. The release lint checks both forms. Use `**Operator action required:**` for actions the operator must take and say "the agent" in operator-facing lines.
- **`/release` and `/fleet-release` are operator-initiated.** Never suggest them in plans, summaries, or next steps. `/release-status` is read-only and fine to suggest.
- **Proposals (`PROP-NNN`) are local bookkeeping.** Never mention one in a CHANGELOG entry, commit, PR, or branch name; describe the change on its own terms.
- **Never publish Claude Code session URLs** (session, share, or session-tied artifact links) in any externally visible surface. This is a public repo.

## Branching

- **PR `fix/<N>-<slug>` / `feat/<N>-<slug>` / `chore/<slug>` branches to `main`**, `<N>` the GH issue number (omit if none). Regular merge.
- **Main is safe as staging.** `/plugin update` only fires when `version` in `plugin.json` changes ([docs](https://code.claude.com/docs/en/plugins-reference#version-management)), so commits on `main` between releases are invisible to installed operators. Brand-new installers and `--plugin-dir` testers get `main` HEAD, so don't leave it knowingly broken for long.
- **Worktree discipline (`claude --worktree`).** The repo root is the worktree (`git rev-parse --show-toplevel`). Never `cd` into, edit, or `git -C` the main checkout or a sibling worktree. The one shared main-rooted path is `.hermit/` (gitignored hermit state). The dev-hermit `worktree-boundary-guard` hook hard-blocks escapes.

## Layout gotchas

- **Sibling-scan pattern**: `${CLAUDE_PLUGIN_ROOT}/../*/.claude-plugin/plugin.json` resolves to `plugins/*/...` and finds every fleet plugin.
- **Old standalone repos are redirect-only zombies**: `gtapps/claude-code-dev-hermit` and `gtapps/claude-code-homeassistant-hermit` redirect here via `git-subdir`. Do not push code there.

## graphify

- **Query first for orientation** (callers, impact, where something lives): `graphify explain "<symbol>()"`, `graphify path "<A>" "<B>"` or `graphify query "<question>"` before grepping or reading source. Use grep for exact strings and once you are editing. The graph can miss call edges, so confirm an impact list with grep.
- **Single-plugin questions (most) pass `--graph plugins/<name>/graphify-out/graph.json`.** The root graph is dominated by core's test harness and never reaches a single-plugin answer. Use the root graph only for `scripts/`, `tests/cross-plugin/`, `marketplace.json`, or cross-plugin questions.
- **Refresh with `bun run graph`** after a pull or when the graph predates the last commit: a stale graph answers confidently about deleted code.
- **In a worktree, query the main checkout's graph** (read-only): `--graph "$(git worktree list --porcelain | head -1 | cut -d' ' -f2)/plugins/<name>/graphify-out/graph.json"`, or the root `graphify-out/graph.json` for cross-plugin questions. The worktree starts from `main`, so that graph fits until your branch changes the code; grep anything you changed. `bun run graph` refuses to run in a worktree.

## Environment quirks

- **Secrets:** env vars → `.env`; secret files (`.pem` etc.) → `.claude.local/`. Both gitignored. Never `.claude/`, which is checked in.
- **Docker paths mirror the host** (`${PWD}:${PWD}` mount): absolute paths are identical inside the container.
- **`rm -rf` is a native deny.** Use `rm -r` for scratch cleanup. Obfuscated forms are classifier-watched, not a second permission engine.
- **Subtree imports are unsquashed**: `git log --first-parent` for the monorepo-only view.
- **CI is path-filtered per plugin** under `.github/workflows/`; root-file changes (`package.json`, `bun.lock`, `tsconfig.json`) trigger every suite.
- **Shell `cd` persists across Bash calls.** Plugin test runners end inside `plugins/<slug>/`, and CWD-relative scripts like `heartbeat-precheck.ts .hermit` then fail silently. Use absolute paths or prefix `cd "$(git rev-parse --show-toplevel)" && …` (never a hardcoded path).

## Verification

- **Confirm Claude Code's own behavior empirically before building on it**, with `/probe`: it owns the tmux session, the sentinel-verdict protocol, and the model choice. Live behavior wins over docs, memory, or assumption; a contradiction is the finding. Under `--plugin-dir`, skills load at session start (relaunch or `/reload-plugins` to test edited skill text).
- **Auto mode suspends wildcarded-interpreter `permissions.allow` rules** (e.g. `Bash(bun */scripts/*.ts*)`), so a hermit's sealed script allow-list buys nothing there. Details: `plugins/hermitd/docs/security.md` § Auto-mode Classifier.

## Rules

- Always use Context7 for library/API documentation, code generation, and setup/configuration steps, without waiting for an explicit request.
- Don't overengineer: the minimum change that solves the task, nothing speculative.
- **This hermit is the plugin-dev special case.** When judging the utility of a feature in `plugins/hermitd/`, don't use this hermit's session history as evidence; target users are downstream operators on Discord/Telegram who don't open feature branches.
