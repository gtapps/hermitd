# hermitd

hermitd turns a project folder into an always-on Claude Code agent that its operator reaches from chat. This repo is its marketplace: seven independently versioned Claude Code plugins under `plugins/<slug>/`, each owning its manifest, code, templates, tests, and changelog. `plugins/hermitd` is core; the others are domain plugins and channels built around it. `.claude-plugin/marketplace.json` is the sole catalog. The root `README.md` is the canonical pitch, and `plugins/hermitd/README.md` mirrors it with links adjusted for the folder, so a content change to one goes in both.

Terms: [`DESIGN.md`](DESIGN.md) defines the people (owner, operators, members and the lab's own groups). The **agent** is the running session, called a hermit in identifiers and model-facing prose. `hatch` writes a plugin's state into the operator's project under `.hermit/`, and `hermit-evolve` upgrades that installed state after a release.

## How these guides load

`AGENTS.md` is every coding agent's one rule source; each `CLAUDE.md` is `@AGENTS.md` plus Claude-only lines ([docs](https://code.claude.com/docs/en/memory#share-one-file-with-other-coding-tools)). There are three levels:

- This file applies repo-wide. It is paid in every session and re-seeded into subagents, so a line here must change behavior often enough to earn its place.
- [`plugins/AGENTS.md`](plugins/AGENTS.md) holds the rules for all plugin code: architecture boundaries, skills and prompts, scripts and hooks.
- `plugins/<slug>/AGENTS.md` adds one plugin's constraints.

Before planning, reviewing, or changing anything under `plugins/`, read `plugins/AGENTS.md`. For each plugin in scope, also read its guide, even for a diff or design discussion. If the work crosses into another plugin, load its guide before continuing there. Detailed inventories and procedures belong in READMEs, docs, or skills.

## Product principles

Weigh these in every plan, change, and review. Before you plan, change, or review how the agent behaves toward people, read [`DESIGN.md`](DESIGN.md), and say so when something departs from it.

- **Audience.** Evaluate features for downstream operators, members and lab-defined groups chatting from any channel. This repo's development hermit is atypical, so its session history is not evidence that a core feature is useful.
- **Native first.** Reuse [Claude Code features](https://code.claude.com/docs) and the plugin catalog before building; on overlap, link instead of reimplementing. Prefer native routes (channels, hooks, session messaging) over tmux pane input or output; use the pane only where no native route exists, and say why in the code.
- **Let Claude Code guard the action.** In auto mode, our default, [its classifier](https://code.claude.com/docs/en/permission-modes#how-the-classifier-evaluates-actions) reviews shell commands and other risky actions, so do not build a second copy. Write a check only for what it cannot decide: who asked, what the lab allowed, and which chat a message may reach. Ordinary file edits in the project can pass without its review, so protected settings keep their own gate, for the normal ways to change them and not every way to write a shell command. When unsure what Claude Code covers, probe it. A native permission prompt holds the whole agent until someone answers, so hermitd adds none. The sender's own request settles it, or the agent refuses at once and says who can do it, or asks in chat.
- **Simplest thing that works.** A new gate, role, setting or question names the real harm it prevents or the person who needs it. Otherwise leave it out, and remove old ones that no longer earn their place.
- **Mechanism, not policy.** Contracts (schemas, permissions, hook protocols, command interfaces) stay strict; content stays loose. Give skills data, goal, and voice and let the model compose. Anything operator-editable must survive `hermit-evolve`. Details: `plugins/hermitd/AGENTS.md` § Authorship layers.
- **Customizability is the product.** Engineers build their own always-on agent on hermitd, so prefer an extension point (skill, routine, hook, config, mod) over hard-coded behavior.
- **Core stands alone.** Domain plugins depend on core; core never imports a sibling, hardcodes a sibling slug in logic, or branches on one being installed (`plugins/AGENTS.md` § Architecture boundaries).
- **Default on, research preview.** Default off only for a feature that needs an operator credential or config, spends real money per invocation, or is destructive. Cover new and existing installations.
- **Proactive for narrow, reversible cleanup.** When the agent can contain a problem by pausing or setting something aside, it acts first and says so plainly, where the lab sends such messages, with a one-reply undo. By default, anyone who can talk to the agent in a routine's chat may undo a pause the agent put on its own failing work (such as a routine's failure pause). Restoring anything else set aside (a checklist line quarantined as a possible injection, something the operator set aside), granting access, running something new, or changing operator-authored policy (INSTRUCTIONS.md, CLAUDE.md, permissions) waits for someone who has that right. Self-healing that only resumes the agent's own work (watchdog restart, explicitly enabled routine retries, retrying unanswered chats) needs no approval.
- **Setup prompt first.** A README with a setup flow leads its Set up section with a copy-paste prompt for a coding assistant (shape: root `README.md`, "Prefer a coding assistant? Send it a prompt"), manual steps after. The prompt asks which agent folder and the real choices first and covers the whole flow. Answers to "how do I set up X" give the prompt first too.
- **Operator-facing words.** Text an operator reads (notices, chat replies, skill output shown to them, changelog operator notes) says "the agent", never "hermit". Identifiers such as `hermit-evolve` and `.hermit/`, and model-facing prose, are exempt.

## Planning lenses

Answer each one in every plan or critique, on top of the product principles above.

- **Operator reach.** What does the operator ask in chat, what does the agent do and say back, and which eval covers it? A docs or config change alone is enough only for extension points that builders use.
- **Language agnostic.** Does it work for an operator writing in any language, without matching on English words?
- **Compared with.** After the Native first check, compare with Claude Tag (official docs) and, for browser and agent-runtime work, Hermes Agent (its source, not its docs) and agent-browser's own guidance. Cite each source, say what to borrow and what does not apply, and skip any with nothing relevant.
- **Always-on.** If the agent restarts or gets another message midway, what is saved, what could repeat, and who is told?

## Build and verify

Code is strict TypeScript for Bun: two-space indentation, single quotes, semicolons. Run commands from the repo root. Tests need Bun 1.5+.

- `bun install --frozen-lockfile`, then `bun check` for types.
- `bun run test` runs every suite, then the root tests. `bun run test <slug>` runs one plugin, and `bun run test <slug> -- <file or -t pattern>` narrows a Bun suite (Core, Feed, Connector, Relay). The runner owns working directories, flags, and timeouts, so never run bare `bun test` in a plugin dir ([testing](plugins/hermitd/docs/testing.md)).
- `bun run dev <target-project>` launches Claude Code in a target project with this checkout's plugins. Hatch core there with `/hermitd:hatch`, then run a domain plugin's own `/<slug>:hatch` where it has one.

When agents share a change, assign each full suite to one agent's main session, not a subagent. Share the command, revision, local edits, relevant tool versions and result. Rerun for changed inputs, uncertain results or requested independent verification. Capture verbose output in a temporary log and read the summary first, preserving the test exit status.

A change is done when:

- A behavior change has regression coverage, the plugin's full suite passing, and a clean `bun check`. A shared contract change also passes `bun run test root`. Plugin guides list special prerequisites.
- A docs-only change has its references, scope, and documentation contracts checked.

Report what changed and which checks passed, failed, or could not run. For each gap, give the reason and what remains unverified. A focused test helps diagnose a failure but does not replace a required suite.

CI is path-filtered under `.github/workflows/`, and root toolchain files trigger every suite.

Use Context7 for library/API docs, code generation, and setup/configuration. Confirm harness-dependent behavior with an isolated live probe before building on it (Claude Code: the installed `probe` skill owns procedure and model); live evidence beats docs, memory, or assumption, and a contradiction is the finding. For permissions work see [Auto-mode Classifier](plugins/hermitd/docs/security.md#auto-mode-classifier). Preserve unrelated work and make the smallest demonstrated fix, nothing speculative.

## Commits and releases

- Conventional Commit subjects. Branches are `fix/<issue>-<slug>`, `feat/<issue>-<slug>`, or `chore/<slug>` (omit the issue if none), merged into `main` with regular merges.
- Shipped behavior gets an entry in `plugins/<slug>/changelog.d/<branch without its prefix>.md`, never in `CHANGELOG.md`, terse like [Claude Code's CHANGELOG](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md): `### Added/Changed/Fixed` headers and plain sentence-case bullets with no component prefix, no leading verb (the header carries the category), and no file table; backticks for commands and paths. `**Operator action required:**` marks operator actions. Root-only and docs-only changes (README, `docs/`, AGENTS.md, CLAUDE.md, comments) get no entry; their rationale goes in the commit or PR.
- `### Upgrade Instructions` holds executable steps for installed project state, never plugin-tree edits. Use `[script]` steps with `run:` and `verify:` for model-free core steps; prose steps go to the evolve runner; the release lint checks both. Preserve operator edits. Follow [Upgrade steps that change or remove what operators call](plugins/hermitd/docs/build-your-agent.md#upgrade-steps-that-change-or-remove-what-operators-call).
- Releases and version bumps are operator-initiated; never suggest them in plans, summaries, or next steps. Tags are `<slug>--vX.Y.Z`. Installed users update only when `plugin.json`'s version changes ([docs](https://code.claude.com/docs/en/plugins-reference#version-management)), so `main` is safe as staging; new installs and direct-source tests get `main` HEAD, so don't leave it knowingly broken.
- PRs explain behavior, rationale, affected plugins, the public issue, and verification. This is a public repo: keep proposal IDs (`PROP-NNN`) out of changelogs, commits, PRs, and branch names, and keep session or transcript content and Claude Code session, share, or session-tied artifact URLs out of every external surface. No em dashes in added text or PR descriptions.
- This repo's own maintainer skills exist twice, in `.claude/skills/` for Claude Code and `.agents/skills/` for Codex, each worded for its harness. Carry a procedure change to both.

## Worktrees and environment

- Launch Claude Code from the repo root; a plugin dir's own `.claude-plugin/` would load the plugin under test as the project plugin.
- `git rev-parse --show-toplevel` is the editing boundary: from a linked worktree, never `cd` into, edit, or `git -C` the main checkout or a sibling worktree. The exception is the shared main-rooted `.hermit/` (ignored live state, not a fixture), touched only for authorized operational work.
- `gtapps/claude-code-dev-hermit` and `gtapps/claude-code-homeassistant-hermit` are redirect-only; never push there. Subtree imports are unsquashed, so use `git log --first-parent`.
- Env secrets go in ignored `.env`, secret files (`.pem` etc.) in `.claude.local/`; never in checked-in `.claude/` or diagnostic output. Docker mounts mirror host absolute paths. Use absolute paths or explicit working directories; CWD-relative scripts fail silently elsewhere. Use `rm -r`, never `rm -rf`.

## Graphify

- Use the installed graphify skill for `/graphify`. Query first for orientation, then verify answers against current source: `graphify explain "<symbol>()"`, `graphify path "<A>" "<B>"`, `graphify query "<question>"`. Use grep for exact strings, while editing, and to confirm impact lists, because the graph can miss call edges.
- Single-plugin questions pass `--graph plugins/<slug>/graphify-out/graph.json`. The root graph (dominated by core's tests) is for root scripts, `tests/cross-plugin/`, marketplace metadata, and cross-plugin questions. Navigate with `wiki/index.md`, and use `GRAPH_REPORT.md` for broad architecture; dirty generated graphs are expected.
- Refresh with `bash scripts/graphify-refresh.sh` (alias `bun run graph`) after code changes, a pull, or when the graph predates the last commit, and check per-target failures. It skips linked worktrees.
- In a worktree, query the main checkout's graph read-only: `--graph "$(git worktree list --porcelain | head -1 | cut -d' ' -f2)/plugins/<slug>/graphify-out/graph.json"` (or its root graph). It reflects `main`, so search source for anything the branch changed.
