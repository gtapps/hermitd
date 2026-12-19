# Hermit Scribe

A maintainer utility skill that files public GitHub issues and comments through a configured GitHub App bot identity. No server, no build, Node stdlib APIs only, run with Bun. A Claude Code plugin, not a standalone project: install from the marketplace (README) into a project where core is already hatched.

## Structure and contracts

- `skills/hermit-scribe/SKILL.md` (`/hermitd-scribe:hermit-scribe`): preserve its sequence: prepare content, run the privacy sanitizer, show the final content, get operator approval, then publish. A clean sanitizer pass never authorizes posting on its own.
- `agents/issue-sanitizer.md`: strips anything personal or specific to the operator's machine and project unless it is clearly part of an upstream hermit plugin. It has no tools: pass it the draft text itself, never a path or an identifier; it must not reconstruct private context.
- `skills/hermit-scribe/file-issue.ts` owns App authentication, classification, dedup lookup, and filing. It signs the App JWT, gets an installation token, and files or comments. Filing is `--publish --stdin [label...]` (line 1 = title, blank line, remainder = body); the `hermit-filed` label is always present and extra labels append to it. Also `--check <proposal-id>` (dedup lookup), `--comment <issue-number> --stdin`, `--templates` (issue-template filenames from the target repo via the API, plus `forms`: each issue form's name, description, labels and field labels/options), and `classify <category> <title-file> <body-file>` (Conventional-Commits `{type, scope, labels, title_line}`, scope resolved against `_hermit_versions` in `.hermit/config.json`). Every mode prints one JSON object per the root helper-output convention. Exports `{ buildLabels, summarizeForm, requireUrl, parsePublishStdin, deriveType, resolveScope, deriveLabels, buildTitleLine }` for unit tests.
- Publish and comment payloads arrive in a single-quoted heredoc on stdin, so nothing is interpolated into a shell command and the auto-mode classifier reads the full text. Keep shell interpolation out of their handling.
- `skills/hatch/SKILL.md`: verifies the core floor via `domain-hatch preflight hermitd-scribe` and stamps `_hermit_versions["hermitd-scribe"]` in `config.json`.

## Configuration

`HERMIT_GH_APP_ID`, `HERMIT_GH_APP_INSTALL_ID`, `HERMIT_GH_APP_KEY_FILE`, and the optional `HERMIT_GH_REPO` override (default `gtapps/hermitd`) are described in `README.md` § Env vars; they come from the project `.env` (Docker `env_file:`) or the `env` block of `.claude/settings.local.json`. The private key lives at `.claude.local/hermit-scribe-key.pem` (gitignored); credentials and keys stay outside the plugin tree. The script targets the configured repo with the bot identity, never the maintainer's ambient `gh` login.

## Development

- No npm dependencies, ever: only the Node stdlib APIs Bun provides (`node:crypto`, `node:fs`) and the global `fetch` (which honours `HTTPS_PROXY`/`NO_PROXY`; `node:https` does not). No `package.json`, no `node_modules`.
- Tests: `bun run test hermitd-scribe` from the repo root; the runner invokes each test file directly. Manual smoke checks: `README.md` § Development.
- Local run against a target project: from the repo root, `bun run dev <target-project>`, hatch core, then `/hermitd-scribe:hatch`.
