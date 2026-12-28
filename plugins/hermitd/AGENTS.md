# Core Hermit

The core plugin: an always-on Claude Code agent that lives in the operator's project, with memory-driven learning, a daily rhythm, idle agency, and operational hygiene. This directory is a Claude Code plugin, not a standalone project: operators install it from the marketplace (`README.md`) and run `/hermitd:hatch` in the target project. Standard plugin layout (`agents/`, `skills/`, `hooks/hooks.json`, `scripts/`, `.claude-plugin/plugin.json`); skills are namespaced `/hermitd:*`.

Two ownership domains meet here and stay separate. The plugin tree ships with a release. The operator's `.hermit/` belongs to them: `hatch` copies `state-templates/` into it and `hermit-evolve` refreshes it.

## Authorship layers

An installed hermit belongs to its operator; they rewrite it and the plugin keeps working underneath.

**Contracts (plugin owns, stay strict).** State-file schemas, hook exit codes and fail-open, the `hermitd-run` → `hermitd-exec.sh` verb path, hatch target stamping, deny patterns, the token/script-mediation boundary.

- `hermitd-exec.sh` resolves a bare name to `scripts/<name>.ts` or `scripts/<name>.sh` under the launched plugin root; `upgrade-*` and `evolve-*` verbs can hand off to the pinned core the project loads.
- The dispatcher rejects `*/*` and `*..*` so a permission glob spanning `/` cannot drive it outside `scripts/`; that rejection is part of the permission boundary.
- There is deliberately no local-verb fallback: `bin/hermitd-run` is a resolver, not an operator-extensible table, and it is a state-template copy that `hermit-evolve` refreshes.
- Before exposing script arguments through a sealed permission grant, read [Script Argument Trust](docs/security.md#script-argument-trust); bind state targets to the current project and preserve path containment checks. Native auto-mode classification is separate from the sealed allow-list.

**Core depends on nothing downstream.** `resolve-siblings.ts` matches name-contains-`hermit`, and core consumes generic metadata from each sibling's `hermit-meta.json`. Startup skill selection belongs to the operator; siblings never declare or set it. Naming a plugin as an example in a comment, doc, or `docker.recommended_plugins` entry is fine; conditioning behavior on it is not.

**Content (operator owns, stay loose).** Extension is declarative:

| Surface | What the operator can put there |
|---|---|
| `routines[]`, `boot_skill`, `shutdown_skill`, `monitors[]` | any skill string, including their own local plugins' skills |
| `config.env`, `docker.recommended_plugins` | arbitrary values |
| `docker.packages` | validated apt package names, rendered at each host lifecycle boundary |
| `INSTRUCTIONS.md`, `HEARTBEAT.md`, `knowledge-schema.md` | free-form rewrite |
| `docker-build.hermit-local.sh`, `docker-entrypoint.hermit-local.sh`, `docker-compose.override.yml`, `.hermit/docker/dnsmasq.hermit-local.conf` | operator-owned image, boot, stack, and DNS customization |

Above the contract line, give skills data, goal, and voice and let the model compose; don't hardcode content, edge-case copy, checklists, or opinions about how the operator should work. Loose is not vague: a skill still states its goal and verdict shape precisely.

**Skill text describes the present, in a colleague's runbook voice.** The model reading a skill never saw earlier versions, so instruction text carries no version pins, issue or proposal IDs, or migration history ("no longer", "now automatic", "backwards compatible"); that belongs in the commit, the CHANGELOG, or a code comment. State each rule once, in the file that owns it, and point at it from elsewhere. Write plain declarative sentences: no shouting caps, no "think hard", one clause of why only where the model would otherwise be tempted. Name the audience instead of a length cap ("someone reading on a phone"). When a step's inputs already determine its answer, move it into a script and delete the step.

**The upgrade rule.** Anything operator-editable must survive `hermit-evolve`, including custom skill strings, routine prompts, Docker packages, and existing edits. A new operator-owned surface says in `### Upgrade Instructions` how existing edits are preserved, not just how the template changes.

## Installed state

Installed state lives in the target project's `.hermit/`; the full set is `state-templates/`.

- `tasks/T-*.md` are commitments, written only through `scripts/task.ts` under the task writer lock; do not add an unlocked record mutation path. A proposal is a task the agent opened, waiting on a decider; `proposals/archive/` holds imported history.
- `state/` is machine state: `runtime.json` owns process lifecycle, `execution.json` records harness execution, plus alert and reflection state, metrics JSONL, and the monitor registry.
- `raw/` holds domain inputs and `compiled/` durable domain outputs (injected at session start), both flat; `raw/.archive/` holds expired artifacts. Contract: [plugin-hermit-storage](docs/plugin-hermit-storage.md).
- The hermit edits INSTRUCTIONS.md only on the request of someone who holds `settings:instructions` (the settings gate checks who asks) under Standard, and proposes a diff under Hardened; it is not a machine-maintained config cache.

### State ownership under residency

A hatched folder can hold more than one session, so every state write has exactly one owner. `scripts/startup-context.ts` decides resident or guest once per session and records the verdict with `scripts/lib/guest-marker.ts`; hooks read it with `isGuest(stateDir, payload.session_id)` and normalize payload IDs through `cc-compat.sessionId` (`scripts/lib/cc-compat.ts`).

- **Resident-owned:** liveness signals, context-reset stamps, operator-activity and open-turn markers, CC-payload snapshots, task bindings, channel-control queues. Gate hook writes on the guest verdict; guest prompts skip resident channel-control stages and guest Stops do not drain resident commands. Startup seeds activity only after residency classification.
- **Folder-shared:** cost and usage logs retain guest provenance. Task records use the locked `task.ts` writer.
- **Session-keyed:** anything that must vary per session is keyed by session id, never a singleton.

A registered monitor or an old fired event is not liveness. Preserve boot/runtime ownership and real liveness checks when changing startup, recovery, or scheduling; [architecture](docs/architecture.md) has the boundaries. `startup-context.ts` is a high-impact hook: preserve its guest/resident side effects and its startup/resume/clear/compact output contracts.

## Hatch target routing

`scripts/domain-hatch.ts` owns target resolution and stamping for every consumer: core `hatch`, `hermit-evolve`, `docker-setup`, and every domain hatch. Routing derives from the plugin's install scope (`claude plugin list --json`): `local` → `.claude/settings.local.json`; `project` → `.claude/settings.json`; `user` or undetectable → the `.local` file. Core `hatch` follows the install scope without asking; a domain hatch may ask for Visibility while no target is stamped. Only `domain-hatch.ts` writes `state/hatch-options.json`. Domain hatches reach it only through `.hermit/bin/hermitd-run domain-hatch <preflight|ensure-target> <plugin-id>`: `preflight` returns `target`/`target_file`/`target_default`/`needs_target_question` plus the version verdict, and `ensure-target` records an operator override. `hermit-evolve` steps 6 to 8 are target-aware and will not re-add committed files after a `.local` migration.

## Migrations and feature defaults

Changes that must reach existing hermits go under `### Upgrade Instructions` in the PR's `changelog.d/` file. `/release` moves them to that version in `CHANGELOG.md`, where `hermit-evolve` executes them, so write them as imperative steps. Changes to installed state ship as upgrade steps, never as migrations in session-start or other runtime code. They write only to `.hermit/`, never into the plugin tree (the seeded `Edit(//**/.claude/plugins/**)` deny enforces it); template changes alone do not migrate operator-editable files. Tag deterministic core steps `[script]` with `run:` and `verify:`, and make their effect idempotent. The runner handles prose steps; declare the operator files a prose step may write on a `touches:` line, because a prose step without one leaves operator files unchanged. Follow the [upgrade instruction grammar](docs/build-your-agent.md#upgrade-steps-that-change-or-remove-what-operators-call) for `**Leftover check:**` declarations.

A new right in an existing area reaches everyone who holds `area:*`: name it in the upgrade notes, and put one too sensitive for that where a wildcard does not reach.

New features ship enabled. Tunable defaults live in `TABLE` in `scripts/lib/config-read.ts` and reach every hermit with the release; `state-templates/config.json.template` holds only written keys (identity, hatch answers, lists). A new list entry or written key goes in the template for new hermits and in Upgrade Instructions for existing ones, noting how to disable it. Skills, `hatch` especially, overlay operator choices onto the template rather than declaring a parallel default object in prose; `tests/template-skill-sync.test.ts` checks that every top-level template key is referenced in `hatch/SKILL.md`. When you choose opt-in instead (credential, per-invocation spend, destructive), say why in the CHANGELOG.

## Shipped agent workflows

The shipped hermit is main-as-orchestrator. The resident handles operator contact and delegates a sub-step to an isolated-context subagent when the step's intermediate context dwarfs its conclusion, it needs no operator contact mid-flight, and main needs only the verdict. A dispatch costs the `CLAUDE.md`/`CLAUDE.local.md` re-seed plus at least two main turns at full context (dispatch and completion ingestion), so batch dispatches and keep trivial sub-steps in a script or the current turn. Workers deliver their own task reports through `task report` and return a compact completion line. Helpers send theirs to the resident by message, which the prompt hook stores; the resident reads the receipt on `REPORT_STORED`. Main owns `AskUserQuestion`, proactive notices, and receipt follow-up. The installed workflow contract is `prompts/resident.md` § Doing the work.

## Development

`bun run dev <target-project>` sets `HERMIT_PLUGIN_ROOT`, which makes `hermitd-run` dispatch to this checkout; `upgrade-*` and `evolve-*` stay eligible to hand off to the pinned core. Fixtures and hook checks are in [docs/testing.md](docs/testing.md). Preserve subprocess coverage for stdin, environment, exit-code, and side-effect contracts. Synchronize processes on explicit readiness or completion signals, not fixed sleeps.

- **Runtime is Bun, no build step.** Hooks and scripts are `.ts` run directly by `bun`; skills are plain markdown. The Bun floor is `required_bun_version` in `.claude-plugin/hermit-meta.json`, read by `doctor-check` and the `hermitd-start` preflight. The Docker template pins its own `BUN_VERSION`; bump both together.
- **No runtime dependencies.** Shipped code imports only the standard library and Bun built-ins (`Bun.*`, `bun:*`, `node:*`); nothing under `plugins/` imports from `node_modules` outside `*.test.ts`.
- **Hooks fail open on transient errors** (catch, exit 0) and read stdin to completion even when unused. Intentional policy gates may block through the hook's documented denial contract; preserve those decisions.
- **`prompts/resident.md` describes behavior, never config values or plugin paths** (routine schedules, channel user IDs, brief times, `permission_mode`, `agent_name`). Those load structurally from `config.json` every session start; restated values leak into the operator's `CLAUDE.md` and from there into INSTRUCTIONS.md prose. Naming a routine by `id` or its `enabled` state is fine.
- **`SKILL.md` is what every invocation pays for; siblings are progressive disclosure.** Keep the path every run takes in `SKILL.md`; move what a branch needs only sometimes into a sibling (`reference.md`, `branches.md`) that the branch `Read`s by section. Trim prose before either.
- **Keep the script-mediation boundary.** State costs tokens only where it crosses into context: hook stdout, skill-driven `Read`s, helper-script output, and native tool results (`CronList` returning full prompt text per entry counts). Hooks and helpers print verdict-sized digests, never raw logs or state dumps. Skills never `Read` unbounded surfaces (`cost-log.jsonl`, `*.jsonl` event logs, the channel DB); front them with a script that returns a bounded summary (`cost-report.ts`, `heartbeat.ts precheck`, `lib/search.ts`). A fixed-line log tail is the ceiling, not the norm, and the wrong shape for per-period questions (reflect's cost-spike detector reads `state/cost-index.json` day totals because a 20-line tail of `cost-log.jsonl` spans one date on a busy install). Session-start injection (`startup-context.ts`, `generate-summary.ts`) is the largest recurring cost; a new section there must justify its per-session tokens against how often it changes behavior. No numeric budgets: this is a rule about where digestion happens, not a size quota.

## Runtime and Docker

- `hermitd-docker up`, `restart`, and `update` regenerate the header-marked Dockerfile and base compose from config before validation and builds, and render the security overlay and netguard files from `docker.security` in the approved copy, so hand edits to those generated files do not apply. Update renders in its pre-build pass. Operator work belongs in the operator-owned surfaces in the table above; the plugin never rewrites the operator files. Compose order is base, security overlay, then operator override. Keep entrypoint classification separate.
- `read_only: true` on the hermit container breaks Claude Code's credential-refresh write path: hermits 401 with `Invalid authentication credentials` once the access token expires (~8h after `/login`) because the refresh write fails silently under the tmpfs / named-volume layout. Do not reintroduce it without proving refresh writes survive the layout.
- The hermit image has no `strace`, and `apt install` is blocked while `read_only: true` is on. For fs/network tracing inside a hermit use `NODE_DEBUG=fs,http,https,net,tls claude ...`.
- Netguard enforce mode is authoritative (verified live, dnsmasq 2.92): with `no-resolv` + `--conf-file`, unmatched queries NXDOMAIN and are never forwarded. `forwarded <host> to 127.0.0.11` lines in `docker logs <stack>-hermit-netguard-1` come from log-only mode, which forwards everything by design. Static `address=/host/ip` records from `dnsmasq.hermit-local.conf` are honored in both modes (`dnsmasq.allowlist.template`). See [Docker security](docs/docker-security.md).
- `grep` with no match breaks `&&` chains in diagnostic one-liners and silently truncates the rest; use `; grep ... || true` when continuation matters.
