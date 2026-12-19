<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
  <a href="https://code.claude.com/docs/en/plugins"><img src="https://img.shields.io/badge/Claude%20Code-plugin-orange.svg" alt="Claude Code Plugin" /></a>
  <a href="CHANGELOG.md"><img src="https://img.shields.io/badge/version-0.1.16-green.svg" alt="Version 0.1.16" /></a>
  <img src="https://img.shields.io/badge/PRs-welcome-brightgreen.svg" alt="PRs Welcome" />
</p>

# hermitd-scribe

Files GitHub issues via a configured GitHub App so they're attributed to a bot identity rather than a personal account. Pure Node stdlib APIs run with Bun; no dependencies, no build step. Maintainer tool.

## Install

> **Core compatibility.** [Hatch](../hermitd/docs/upgrading.md#domain-hatch-preflight) checks both the installed core package and the version applied to the project. Use [`required_core_version`](.claude-plugin/hermit-meta.json) for the current minimum. If the installed package is too old, [update it](../hermitd/docs/upgrading.md) first. `/hermitd:hermit-evolve` only migrates project state.

Requires `hermitd` ≥1.4.57. Upgrade core with `/hermitd:hermit-evolve` before installing or running this plugin.

```bash
claude plugin install hermitd-scribe --marketplace gtapps/hermitd --scope local
```

## GitHub App setup

The plugin requires a GitHub App with `Issues: Read & write` permission installed on the target repo.

1. **GitHub Settings → Developer settings → GitHub Apps → New GitHub App.**
2. Name the App (this name becomes the bot identity on filed issues). Set Homepage URL to anything; disable Webhook.
3. **Permissions → Repository permissions → Issues**: `Read & write`.
4. **Create GitHub App.** Note the **App ID** on the settings page.
5. **Private keys → Generate a private key.** Save the `.pem`.
6. **Install App**, choose account/org, select target repo(s).
7. The installation URL is `github.com/settings/installations/{INSTALL_ID}`. Note the ID.

Store the key in a gitignored location:

```bash
mv ~/Downloads/<your-app>.*.pem .claude.local/hermit-scribe-key.pem
```

## Env vars

| Var | Description |
|-----|-------------|
| `HERMIT_GH_APP_ID` | App ID from the App's settings page |
| `HERMIT_GH_APP_INSTALL_ID` | Install ID from the installation URL |
| `HERMIT_GH_APP_KEY_FILE` | Absolute path to the `.pem` private key |
| `HERMIT_GH_REPO` | Optional. Target `owner/repo`. Default: `gtapps/hermitd` |

Set them in your project `.env` (loaded by Docker hermit via `env_file:`) or in `.claude/settings.local.json` `env` block for interactive sessions.

## Setup

Run `/hermitd-scribe:hatch` after configuring the env vars above. It verifies the core version floor and stamps `_hermit_versions["hermitd-scribe"]` in `.hermit/config.json`. Publishing and commenting run without a native permission prompt: the skill pauses for operator confirmation after the sanitized preview, and the full text rides inline on stdin so Claude Code's auto-mode classifier reviews it.

## Usage

Trigger phrases:

- `file T-20261106-090000 as a GH issue`
- `open an issue for T-20261106-100000`
- `file <task handle> as a GH issue`
- `file PROP-NNN as a GH issue`
- `report this to the tracker`
- `file a GH issue for [description]`

For proposal-backed issues: the skill resolves a T-id, task handle or older proposal id through `.hermit/bin/hermitd-run task list .hermit --all --json` with `--id`, `--handle` or `--dedupe-key proposal:PROP-NNN` (retrying older ids zero-padded to three digits). No match stops; several matches are listed for selection. It reads `.hermit/tasks/<id>.md` metadata (`id`, `title`, `category`, `dedupe_key`) and its `## Proposal` section through the end or a trailing `## Lessons` heading, excluding migrated frontmatter from the draft, then builds a Conventional Commits title (`<type>(<scope>): <title>`, e.g. `feat(homeassistant): integrate HA History API`). Type is derived from `category` (`bug` → `fix`, `infrastructure`/`investigation` → `chore`, otherwise → `feat`); the recognized scope vocabulary is derived from the keys of `_hermit_versions` in `.hermit/config.json`, scanned against explicit mentions in the proposal text first (`plugins/<slug>/` paths or whole-word slug occurrences), falling back to the lone activated fleet hermit when no explicit target appears, with the `hermitd-` prefix stripped. Scope is omitted when signals are absent or ambiguous. The body is translated to English at the GitHub boundary (technical identifiers, code, and frontmatter are preserved verbatim); a `Filed via hermit-scribe · proposal={id}` footer is appended after sanitization.

For ad-hoc issues: supply title and body directly. The operator's title is passed through verbatim (no CC enforcement); translation and sanitization still apply.

All issues get the `hermit-filed` label. Proposal-backed issues also receive a type label derived from `category` (`bug` → `bug`; `infrastructure`/`investigation` → `chore`; otherwise `enhancement`) and, when a single plugin scope was resolved, a scope label matching the stripped slug (e.g. `homeassistant`). These labels must already exist on the target repo — unknown ones are silently dropped or auto-created by GitHub, so filing never errors on a missing label.

### Dedup

Before filing, the skill checks both `--check {T-id}` and, for migrated records, `--check PROP-NNN`. An existing footer match, migrated `gh_issue:` URL, or `GitHub issue:` note in `## Decisions` means it was filed: the skill shows the URLs and asks whether to skip or proceed. After filing it records the literal URL with `printf 'GitHub issue: %s\n' '{url}' | .hermit/bin/hermitd-run task note .hermit {id} --decision`, preserving previous notes. If the record refuses the note or is no longer open, it reports the URL only. The footer is appended after sanitization so dedup provenance survives.

### Privacy sanitization

Before showing the preview, the skill passes the draft through the `issue-sanitizer` subagent. It strips anything personal or specific to the operator's machine and project unless it's clearly part of an upstream hermit plugin (`hermitd`, `hermitd-dev`, `hermitd-homeassistant`, `hermitd-fitness`, `hermitd-scribe`) or the hermit state tree (`.hermit/...`). Secrets, `.env` content, connection strings, internal hostnames/IPs, and non-public URLs are always stripped even when they look technical. Stripped content is replaced with `<redacted>`.

The operator can un-redact specific items during the preview step if a particular value is load-bearing for the issue.

### Operator preview

The cleaned title and body are shown to the operator before filing as a single message (body fully inlined, confirmation prompt last). The operator can confirm, edit (iterative: re-previews until satisfied), or cancel. If the target repo defines issue forms (`.github/ISSUE_TEMPLATE/*.yml`), the agent picks the one that fits (bug report, feature request), writes the body under the form's field headings (`### <label>`) and applies the form's labels, so the issue reads like one filed through the form. For each dropdown, such as a priority field, the preview shows the option the agent proposes and the operator can change it. A repo with only Markdown templates gets an informational note naming them instead.

## Errors

`file-issue.ts` prints one JSON object per run; a failure is `{"error":"<token>[:detail]"}` with exit 1.

| Error | Cause |
|-------|-------|
| `missing_env:<NAME>` | Required env var not set; check `.env` |
| `missing_key_file:<path>` | Key file path wrong or missing; check `.env` |
| `gh_401:Bad credentials` | Wrong App ID, install ID, or key file |
| `gh_404:...` | App not installed on target repo, or repo name typo |
| `gh_422:...` | Empty title or GitHub validation error |
| `invalid_repo:<value>` | Malformed `HERMIT_GH_REPO` (not `owner/repo`) |
| `proxy_refused:...` / `proxy_unreachable:...` | Request never reached GitHub; check `HTTPS_PROXY` |
| `no_html_url` | Nothing was filed; `HERMIT_GH_REPO` likely names a renamed repository |

## Safety

- `*.pem` is gitignored. Private key never committed.
- Key is read at runtime; never appears in session files, proposals, or memory.
- Missing env vars produce a clear error and non-zero exit. No silent no-ops.
- **Sandbox**: `file-issue.ts` makes two HTTPS calls to `api.github.com`. The hermit's standard sandbox profile has unrestricted network; custom profiles that restrict outbound HTTPS need to allow `api.github.com`. The script honours `HTTPS_PROXY` and `NO_PROXY`, so it also works on hosts whose only egress is a proxy.

## Architecture

```
hermitd-scribe/
  ├── agents/
  │     └── issue-sanitizer.md  redacts non-hermit content from draft body
  ├── skills/hatch/
  │     └── SKILL.md            core preflight check + version stamp
  └── skills/hermit-scribe/
        ├── SKILL.md            trigger phrases + preview-and-wait filing flow
        └── file-issue.ts       stdlib: JWT → install token → POST /issues; --stdin, --check, --templates, classify
```

`file-issue.ts` is a single-shot script run with Bun: signs an RS256 JWT from the App private key, exchanges it for an installation access token at `POST /app/installations/{id}/access_tokens`, then `POST /repos/{owner}/{repo}/issues` with the derived label set (`hermit-filed` always, plus any extra labels passed as trailing positional args). Two HTTPS round-trips per invocation. Bun is required (Claude Code already provides it).

## Development

Manual smoke checks (no network needed; both should fail cleanly on the missing key, not crash):

```bash
# Missing key file: exits non-zero with a clear error
HERMIT_GH_APP_ID=1 HERMIT_GH_APP_INSTALL_ID=2 HERMIT_GH_APP_KEY_FILE=/nonexistent \
  bun "$CLAUDE_PLUGIN_ROOT/skills/hermit-scribe/file-issue.ts" --publish --stdin <<'EOF'
t

b
EOF

# Extra label args parse cleanly and reach token acquisition
HERMIT_GH_APP_ID=1 HERMIT_GH_APP_INSTALL_ID=2 HERMIT_GH_APP_KEY_FILE=/nonexistent \
  bun "$CLAUDE_PLUGIN_ROOT/skills/hermit-scribe/file-issue.ts" --publish --stdin \
  enhancement homeassistant-hermit <<'EOF'
t

b
EOF
```

`--publish --stdin` reads the issue title from line 1 and the markdown body after the blank line; `--comment <issue-number> --stdin` reads the comment body from stdin. Both use single-quoted heredocs so nothing is interpolated into shell commands and the auto-mode classifier reads the full text. Unit tests: `bun run test hermitd-scribe` from the repo root.

## License

[MIT](LICENSE)
