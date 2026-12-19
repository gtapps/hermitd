# Laravel Forge Hermit

A Laravel Forge domain layer for `hermitd`: deployment skills, server and site management, estate health monitoring, and a daily failed-deployment scan, all over the official `laravel/forge-sdk` PHP v4.

## Architecture

- The agent calls `php/forge.php <command>` directly via Bash. It is the dispatch script: curated commands, generic dispatch, native approval.
- `php/forge-operation.php` is the write gateway and the security-critical file. Request capture, canonicalization, plan storage, and the hash check live there, with no CLI parsing or output formatting, so `php/tests/run.php` drives it directly. Blocks A and B run first in that suite for a reason: if the captured request is not what the SDK would really send, every other guarantee is decorative. They are essential when changing the write gateway.
- `php/forge-lib.php` holds derived predicates (`isEndpointMethod`, `takesOrgFirst`), deny tiers, policy loading, and the output scrubber.
- Preserve the SDK boundary: the SDK handles all HTTP, with no second HTTP client, Bun bridge, or manually maintained endpoint registry. Hatch installs `laravel/forge-sdk` `--no-dev` through Composer into the consumer project's `.hermit/forge-runtime/vendor/` (persistent, bind-mounted in Docker, isolated from the app's own Composer files). `php/composer.json` and `php/composer.lock` ship; `php/vendor/` is gitignored and never committed.
- Hatch registers the `hermitd-laravel-forge:forge-failed-deploys` routine with `reflect --check-id forge-failed-deploys --check hermitd-laravel-forge:forge-failed-deploys`; its cadence lives in `config.routines`. That skill is analysis-only.
- `forge-deploy` runs preview, approve, deploy, and writes a deploy-incident artifact on failure. `forge-logs` covers deployment and server logs and has a triage mode.
- `tests/skill-structure.test.ts` pins the `SKILLS` list; a new skill goes there too. `DOCKER.md` has the apt deps and DNS allowlist for `/docker-setup`.

## Rules

- **Surface, then approve, on every write.** Preview first, relay the canonical target, then invoke the execution command for native approval. No exceptions. This is the shipped Forge workflow, not a restriction on local source edits.
- **Write approval.** Curated `deploy`, `server-reboot`, and generic `execute <plan-id>` use Claude Code native approval through project permission rules. Generic execution also re-captures the request and enforces its hash, expiry, policy, and single use. A plan hash binds the request and operator approval supplies authority; neither substitutes for the other.
- **Never echo, cat, or Read `.env`.** Check credential state with `forge.php check` (one JSON object; branch on `status`: `missing`, `invalid`, `unreachable`, or `ok`).
- **Deployment and server logs may contain secrets.** Scrub before relay and before persistence.
- **Generic dispatch reaches the whole SDK minus two deny tiers** (`secrets`, `destructive`), because the Forge API token is what authorizes an operation; this plugin owns autonomy and context hygiene, not authorization. Reads go through `call`, writes through `preview` → approval → `execute <plan-id>`. Reachability is derived from the installed SDK by reflection and from the captured HTTP verb, never from a hand-maintained list. Preserve the deny tiers and the supported operator policy overrides; `forge.php policy` prints the effective state.

## Hatch target routing

Core's `scripts/domain-hatch.ts` owns target resolution and `hatch-options.json`. `/hatch` Step 1 runs `.hermit/bin/hermitd-run domain-hatch preflight hermitd-laravel-forge`; its Native approval rules step records Visibility with `domain-hatch ensure-target hermitd-laravel-forge --target <choice>` when `needs_target_question` is true. The native-permissions installer adds missing project ask rules and the `Edit(.env)` deny without changing operator settings.

## Tests

`bun run test hermitd-laravel-forge` needs the PHP version and extensions required by `php/composer.json`, plus Composer. The runner installs the SDK fixture into `php/vendor/` itself, then runs `php/tests/run.php`, the CLI and permission tests, and the structural lints separately. Plain `bun test` is not a substitute: the structural files call `process.exit()` and can end its runner early.
