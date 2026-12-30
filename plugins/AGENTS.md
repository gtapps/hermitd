# Plugin code

Rules for everything under `plugins/`, in every plugin. Each plugin's own `plugins/<slug>/AGENTS.md` adds its constraints on top.

## Architecture boundaries

- Dependency runs one way. Domain plugins depend on core; core never imports a sibling, hardcodes a sibling slug in logic, or branches on one being installed. It discovers siblings generically, by a plugin name that contains `hermit`: `scripts/resolve-siblings.ts` filters `claude plugin list --json`, and in a checkout the scan `${CLAUDE_PLUGIN_ROOT}/../*/.claude-plugin/plugin.json` finds every plugin. It consumes only what they declare in `hermit-meta.json`. Siblings cannot import core either: shared logic ships as a `hermitd-run` verb behind a `required_core_version` floor.
- A domain plugin declares `required_core_version: ">=X.Y.Z"` in `.claude-plugin/hermit-meta.json` (read by `doctor-check.ts`), mirrored by `requires` there and `dependencies` in `plugin.json`; update all three together. `hermit.*` extensions live in hermit-meta.json.
- Work gated on a Claude Code version raises that plugin's `engines["claude-code"]` (`>=X.Y.Z`) in `plugin.json`; no feature detection or old-host shims.
- Domain plugin `skills/`, `agents/`, `state-templates/`, and `docs/` carry core-facing terminology; sweep them when core wording changes.
- Core's `scripts/domain-hatch.ts` and `lib/domain-hatch/` own target resolution and `state/hatch-options.json`; consumers use `domain-hatch preflight` and `ensure-target`. Read those contracts before changing routing, [the storage contract](hermitd/docs/plugin-hermit-storage.md) before changing plugin storage, and [routine authoring](hermitd/docs/routine-authoring.md) before changing routine registration.

## Skills and prompts

- **Model-facing prose.** Follow Anthropic's [skill authoring guidance](https://platform.claude.com/docs/en/agents-and-tools/agent-skills/best-practices). After compaction Claude Code [re-attaches only a skill's first 5,000 tokens](https://code.claude.com/docs/en/skills), so rules every run needs come first and conditional detail goes in supporting files linked from `SKILL.md`. Before merging reworded core text, run the cases that check it (`bun run evals run <case>... --model <model> --runs 3 --spend <usd>`; `bun run evals due` lists the suites). Evaluate a skill on every model intended to use it; state each one's production effort and plan effort arms with the maintainer before paid runs (`plugins/hermitd/evals/README.md#effort`).
- **Skill text.** A skill states its present inputs, goal, workflow, and result. History goes in changelogs or code comments, branch detail in sibling files. Refer to an agent as `<plugin>:<agent-name>`; a bare name fails with "Agent type not found".
- **Structure before prose.** Before adding an instruction, check whether a script, hook or setting can enforce it by structure, in any language and on any channel. Keep prose for judgment.
- **Delegation.** Match the agent description and final instructions to the calling skill. Distinguish the instructions the caller supplies from the material being analyzed. Say who applies changes, what counts as finished or blocked, and what the caller receives in each case.
- **Skills never resolve config.** A fact needed on most turns goes in session-start context (core: `startup-context.ts`, re-injected after compaction). A config-driven decision travels in the JSON of a script the skill already runs, naming the sibling file for a long branch. Never add a tool call only to fetch a verdict, and keep settings that Claude Code or a hook enforces out of context.
- **Typed-only skills.** `disable-model-invocation` removes a skill from the model, routines, helpers, and chat channels. Use it for managing the agent itself and for side effects no native ask or approval covers; anything already behind the settings gate or an approval stays model-invocable.

## Scripts and hooks

- **Runtime.** Shipped TypeScript uses standard-library and Bun APIs only, with no `node_modules` imports outside `*.test.ts` and no build step; root dependencies are dev tooling. Two host-provided imports are exempt: type-only `claude-code` imports under `plugins/hermitd/mod/`, and `openclaw/plugin-sdk/*` under `plugins/hermitd-relay/openclaw/`.
- **Hooks** drain stdin fully and keep their own failure contract, including intentional fail-closed gates.
- **Token discipline.** Hook stdout, skill-driven reads, helper output, and tool results enter operator context, and every tool call re-reads that context from cache, so cache traffic dominates an always-on agent's spend. Use scripts for deterministic work, never the model reproducing calculations. Print verdict-sized digests, and front unbounded surfaces (JSONL logs, DBs) with a script that returns a bounded summary. Pattern: `plugins/hermitd/AGENTS.md` § Development.
- **Helper script output.** Exit 0 for every expected outcome and 1 only for a real failure. Data is one whole-stdout JSON object; keys, `status` values, and `reason`/`error` tokens are snake_case. An alternative outcome is `{"status":"<value>","reason":"<token>"}`, nothing to report is bare `OK`, and a failure is `{"error":"<token>[:detail]"}`. No positional pipe lines. Hooks, Monitor and shell-parsed lines, and operator-script protocols (routine gate `SKIP`/`WAKE`, expiry probes) keep their own grammar.
