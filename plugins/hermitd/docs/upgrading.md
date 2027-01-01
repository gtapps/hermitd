# Upgrading

An upgrade changes two things. The host installs the plugin code, then each agent applies migrations to its own project. Use [one command](#one-command-recommended) for a routine update. If a plugin's setup stopped at a version check, start below.

## Domain hatch preflight

From the agent's project folder, run `.hermit/bin/hermitd-run domain-hatch preflight <plugin-id>` with the plugin's bare name (without the marketplace suffix). This read-only check returns JSON. If the launcher is missing on a new install, run `/hermitd:hatch` first.

Compare the plugin's requirement (`core_floor`) with the core package the launcher resolved (`core_installed`) and the version applied to this project (`core_applied`, from `_hermit_versions.hermitd` in `.hermit/config.json`). Preflight checks the package first. Follow the returned `next_steps` in order.

| `action` | What to do |
| --- | --- |
| `bootstrap_core` | Core couldn't read the project config. Check the folder and recover an unreadable config on an existing install. For a new project, type `/hermitd:hatch` before the plugin's hatch. |
| `upgrade_core_package` | Run `hermitd update` on the host. Evolve alone can report everything current because it only has the old package's migrations. Let startup apply the update, then use `/hermitd:hermit-evolve` if migrations are still pending. |
| `upgrade_core_applied` | The package meets the requirement. Let any active migration finish or type `/hermitd:hermit-evolve` in this project's session to apply pending migrations. Leave the version stamps to the migration runner. |
| `full` or `verify` | The version check passed. Run `/<plugin-id>:hatch`. It runs setup or verifies an already matching plugin version. |

After recovery, repeat preflight and resume the plugin's hatch on `full` or `verify`. If you get `error` instead of an action, check the plugin name and installation in this folder with `claude plugin list`. The operator types [management commands](#typed-management-commands) in the session. A chat request cannot run them.

---

## Core Plugin

### Claude Code behavior this depends on

Claude Code v2.1.271 and later provides `SubagentHandback` to local non-fork subagents in auto mode. The upgrade hook asks the matching runner to finish once if its receipt has no terminal outcome. In other permission modes the hook is inactive. Reopen this check if Claude Code renames the tool, changes the agent id in the hook input, or stops continuing the runner after a denial. The upgrade summary uses the receipt in every mode. [Claude Code tools reference](https://code.claude.com/docs/en/tools-reference)

### One command (recommended)

In the agent's own session (a terminal or the Claude app), `/hermitd:hermit-update` is the one command you type. It pulls the new version and restarts an agent started by `hermitd start`, and the new version runs the upgrade by itself when it boots. A session you launched yourself keeps running, so restart it to finish. A Docker agent takes only the host command below.

From the project root, run `hermitd update`. From anywhere on the host, use `hermitd update <name>` with a name from `hermitd list`. On a host agent the update first runs `claude update`, then moves the durable plugin pins, both under the agent's own [Claude profile](always-on-ops.md#which-claude-profile-an-agent-uses), whatever profile your shell uses. A Docker update refreshes the host plugin and rebuilds the container with the latest Claude Code. The update restarts the resident with resume requested, and `hermit-evolve` applies pending migrations at startup. An always-on agent restarts again when quiet after applying them. A changed resident prompt starts a fresh conversation.

```bash
hermitd update
```

Docker agents also accept `--plugins-only` (update plugins and restart the container without rebuilding the image), `--cc-only` (rebuild with the latest Claude Code without updating plugins), `--dry-run` (show the plan) and `--yes` (skip the update confirmation). With `--plugins-only`, the update stops before the restart when the image's Claude Code is below the new core's minimum or a plugin needs a newer one. Run `hermitd update` without the flag to rebuild. Every Docker update also checks the Bun in the image the restart would start, after any rebuild. Below the new core's minimum, or when the check cannot run, it stops before the restart and the agent keeps running; a `Dockerfile.hermit` you maintain needs its `BUN_VERSION` raised, or a Convert through `hermitd setup docker-customize`. Host agents accept `--dry-run`, `--yes` and `--no-cc-update`, which leaves Claude Code alone. `claude update` failing, for example under Homebrew, another package manager or an npm install without write access, is only a warning: it is recorded in the update history (`cc_update`), and the restart uses whatever Claude Code is installed. When that Claude Code is below the new core's minimum, the update stops before the restart and asks you to update Claude Code first. A Docker update requires the project's host tmux session to be stopped.

Docker updates normally check for pending Docker input changes before updating the host plugin. If the running agent has a newer core, a confirmed update first updates the local or project host core, verifies it and then checks Docker inputs. A declined review leaves that host update in place. With `--cc-only`, update the host core separately using the command shown. The host refreshes the backing marketplace before updating a local or project core. Before a manual update or install, run `claude plugin marketplace update hermitd` so it does not use a stale catalog. A shared user-scope host core is never updated by this command. When it is behind, run `claude plugin marketplace update hermitd && claude plugin install hermitd@hermitd --scope local` in the project, then retry. This enables the plugin in `.claude/settings.local.json` and takes precedence over user scope. The container has its own plugin registry. The upgrade inside the container can also change those inputs and trigger a second check before rebuilding or restarting. Docker changes need a person's own yes; `--yes` does not count as one. If the command stops for approval, run `hermitd approve` in a terminal, then rerun `hermitd update` to finish. `hermitd approve` says when nothing changed since the last approval, and when the approved set has not started yet, what starts it. If `hermitd approve` reports that the installed core predates approval, run `hermitd update` first. For a shared user-scope core, install locally as described above. See the [host trust boundary](docker-security.md#host-trust-boundary).

Every agent does this on its own: when one starts with a version gap, it finishes its startup turn and runs `hermit-evolve unattended` from its own command queue. An agent started by `hermitd start` (tmux or Docker) then restarts once when quiet, so the next start runs on the migrated state. A session you launched yourself keeps running. If the agent's command queue is not loaded, the upgrade waits and `hermitd doctor` reports the gap.

Update a running agent with `hermitd update`. Before the restart it runs the upgrade's script steps up to the first one that needs the agent. The agent does the rest after the restart and asks the same questions as an upgrade at start. Restart any session that was open during the upgrade.

If an upgrade says that its technical notes were held back, or they never arrived, they are still saved with the agent. As an operator, send it this in the chat where technical details belong:

```text
Read the notes in the newest .hermit/state/upgrade/attempts/*/receipt.jsonl and send me every one in full.
```

If another upgrade ran since, say which one you mean, by version or date, instead of "the newest".

### Typed management commands

A host agent's own session takes four management commands, typed by the operator in a terminal or in the Claude app (Remote Control). Chat cannot start them; the upgrade at start above is the only one the agent runs by itself:

- `/hermitd:hermit-update` runs `hermitd update` without its prompt, then restarts an agent started by `hermitd start` once it is quiet.
- `/hermitd:hermit-restart` restarts the agent once it has been quiet for about a minute; the conversation resumes. If the agent stays busy for 15 minutes, the restart is dropped and the agent says so.
- `/hermitd:hermit-doctor --fix` runs `hermitd doctor --fix` and relays its result.
- `/hermitd:hermit-evolve` applies a pending upgrade by hand. `hermitd update` and a core update queue it at boot, so type it only after updating a domain plugin with `claude plugin update`, or to recover.

Each one runs only on a turn that opens with that typed command; asking in prose, from chat or from another command is refused. Typed update and repair work on Standard and Hardened alike. On a Docker agent, `/hermitd:hermit-restart` restarts the session inside the container, while update and repair answer that they run on the host: use `hermitd update` and `hermitd doctor --fix` there. The `hermitd update` spellings are denied in the agent's own shell on every install. See [security](security.md#trust-model).

Terminal updates on host and Docker restart the resident to load the updated plugins, the rewritten launch overlay and the monitors. Before the restart, the updater waits for any `hermit-evolve` turn that is still running, typed by hand or left from an earlier upgrade, to deliver its summary. It then waits up to two minutes for quiet, including delegated routine work. The updater then proceeds with shutdown. A routine still running when stopped gets [interrupted-run recovery](routine-authoring.md#interrupted-runs) when the updater supports it. The update installing this behavior may still use the previous updater. Pending runs from older versions lack a saved destination. If the routine names a chat, those notices stay pending to avoid sending work to a different client. If the evolve wait times out, or the update is interrupted before the restart, nothing restarts, and the update asks you to rerun `hermitd update`. When the agent starts, it runs `hermit-evolve` and then restarts once more when quiet. On Docker, the update refreshes an unmodified entrypoint in its pre-build pass before launching evolve. An evolve run started by hand, or an update that reports `deploy_pending`, asks you to run `hermitd update` to rebuild with the changes. A watchdog without `await-upgrade` makes the update print a note and go ahead without that wait.

In a host terminal, `hermitd doctor --fix` upgrades an outdated Bun installed by bun.sh in the default location or by Homebrew without another prompt. All agents using that installation share the newest version. For other installations, follow the printed instructions. To restore a bun.sh version, replace X.Y.Z in `curl -fsSL https://bun.sh/install | bash -s "bun-vX.Y.Z"` with the previous version.

Doctor runs again on the upgraded Bun. For a host agent, run `hermitd restart` to refresh the watchdog PATH. For Docker, doctor opens a pending review and waits for your answer. Only a yes applies the changes. A rebuild includes its own review. Both the Bun upgrade and the review are skipped without a terminal or during an update.

`hermitd doctor` prints what needs attention, and for a Docker agent also the state of its image. `--full` prints every check and then the problems again. `--json` prints the full report as one JSON object, with `--full` or without it: the report saved in `.hermit/state/doctor-report.json`, plus the checks only the host can make for a Docker agent. Both work with `--fix` and report the state after the repairs; with `--json`, repair messages go to stderr.

External updates end with `hermitd doctor --fix` after removing the update marker. The pass queues a pending core upgrade once if the agent's start has not already queued it, repairs a policy-safe watchdog scheduler, then re-checks and prints the remaining manual actions. It does not change the update's exit status. `.hermit/state/update-history.jsonl` records a `doctor` field: `ran` with non-ok check ids and statuses from a report inside the pass window, `error` if the pass failed or produced no current report, or `skipped` with reason `self_run` for a host update run by the resident. A doctor error asks you to run `hermitd doctor` from a terminal. An update that stops after a plugin update ran (approval refused, image build, restart or start failed, interrupted) keeps its exit code and records a shorter row: `doctor` `skipped` with reason `stopped`, `ts`, `trigger`, `mode`, `plugins`, `pins_verified` (whether the plugin versions were read back after the update), `restarted`, and `await` with status `stopped` and a reason (`approval_failed`, `image_build_failed`, `container_bounce_failed`, `host_start_failed`, `interrupted`, `marker_failed`). It carries none of the target-specific fields such as `image_built`, `cc_before`, `cc_after` or `cc_update`.

On a Docker agent whose container is down and whose image is missing its runtime, `hermitd doctor --fix` in a host terminal rebuilds the image and starts the container. If doctor finds this during an update, it asks you to run the repair separately.

The Continue prompt and Docker approval each expire after ten minutes. A confirmation timeout cancels the update before it moves any pins. An approval timeout records the change as waiting. Use `hermitd update --actor kind:id` to identify a caller, for example `--actor fleet:maintenance`. Terminal runs default to `operator:terminal` and other CLI runs to `cli`.

The attempt id is recorded as `attempt_id` in update history. `hermitd status --json` exposes the current attempt under `upgrade`, including its state, stage, installed, loaded and applied core versions, open decisions and last receipt event. To see what blocks a stopped upgrade, read `blocking_questions`: the open questions about its failed steps, including ones an earlier upgrade asked, each with `task_id`, `question` and `answered`. `answered: true` means the answer is saved but the question is still open. `open_decisions` counts only questions the current upgrade asked, so it can be 0 while an older one blocks. A loaded version is available only for the current agent boot. Docker host status reports it as `null`. The first update from an older core uses that core's updater. The new updater takes effect on subsequent updates.

### Manual

If you'd rather drive it by hand:

**1. Refresh the marketplace catalog first.** `plugin update` moves the pin against whatever version is already in the local cache — it does not git-pull the catalog itself. Auto-refresh is off by default for third-party/local marketplaces like this one, so a new upstream release stays invisible until you refresh:

```bash
claude plugin marketplace update hermitd
```

**2. Move the plugin pin (durable).** Refreshing the marketplace alone does NOT update the installed version — it only stages it; the pin reverts on the next restart. Use `plugin update` with the full marketplace-qualified id and your install scope (a bare plugin name fails with "not found"):

```bash
claude plugin update hermitd@hermitd --scope local
```

**3. Restart the agent** in each project that uses the plugin. The upgrade is queued when it boots. If it did not run, type this in its session:

```
/hermitd:hermit-evolve
```

This detects the version gap, shows what changed, prompts for new settings, refreshes templates and the Docker entrypoint.

### 4. What if I don't upgrade?

`hermitd-start.ts` merges missing config keys from defaults at runtime. Session start shows a soft nudge: "A hermit upgrade is available."

### 5. "Stale Plugin Runtime" — the opposite case

If session start reports `---Stale Plugin Runtime---`, the session is running a plugin copy *older* than the version this hermit has already applied. That is a stale install, not a pending upgrade, and `/hermitd:hermit-evolve` cannot fix it — it would either no-op or try to stamp the older version. The notice prints the path the session loaded; find the entry with that path in `claude plugin list` and update it with that entry's own scope:

```bash
claude plugin update hermitd@hermitd --scope <local|project|user>
```

Then restart the session. A scope-less `plugin update` targets the default scope and can leave the stale entry in place. If the notice appears when running `hermitd start` instead, it is the marketplace clone that lags: `claude plugin marketplace update hermitd`.

**Deliberately rolling back to an older core?** Nothing undoes an upgrade by itself. These steps take an agent from 1.5.0 back to 1.4.68, in the agent's folder:

1. **Set the old files aside.** Run `hermitd run backup status`, on Docker as `.hermit/bin/hermitd-run backup status` inside `hermitd docker bash`. The folder that holds `newest_copy` has the [private copies](backup.md#the-private-copy) of the last 7 days. Take the newest one from before the upgrade: its `.hermit/config.json` still has the old version under `_hermit_versions`, and `.hermit/OPERATOR.md` is there. From it, copy `.claude/settings.json`, `.claude/settings.local.json`, `.gitignore` and, on Docker, `Dockerfile.hermit`, `docker-compose.hermit.yml` and `docker-entrypoint.hermit.sh` to `.claude.local/rollback/`. If there is no such copy, take what your Git history has. `.claude/settings.local.json` is never in it: step 4 says what to do then.
2. **Install the older core**, with the scope `claude plugin list` shows now. On Docker, do it inside `hermitd docker bash`. The core on the host can stay newer.

   ```bash
   claude plugin marketplace remove hermitd
   claude plugin marketplace add 'gtapps/hermitd#hermitd--v1.4.68'
   claude plugin install hermitd@hermitd --scope <local|project|user>
   ```

   The first command removes every plugin of this marketplace, with its saved options, from all agents that use the same Claude config folder. Install the others again too, each in its own agent's folder. They all get the versions of that release.
3. **Stop the agent:** `hermitd stop`.
4. **Put the old settings back.** Copy `.hermit/state/config-before-access-upgrade.json` over `.hermit/config.json`. It is the whole config from before the upgrade, so settings changed since then are lost. Check that `hermitd` under `_hermit_versions` is the version you installed, and correct it by hand if not: `evolve-finalize` never lowers it (`core_version_regression`). Then put back the two settings files and `.gitignore` from step 1. Without the old permission rules, 1.4.68 no longer asks before it edits its settings or prompts, or force-pushes. If you have no old copy of the file that held them, delete `.hermit/state/ask-offered.json` and run `.hermit/bin/hermitd-run apply-settings .claude/settings.local.json deny standard` (`.claude/settings.json` if setup used that one), on Docker inside `hermitd docker bash` before step 3. It adds the standard rules of 1.4.68 and keeps yours.
5. **Rename `.hermit/INSTRUCTIONS.md` to `.hermit/OPERATOR.md`**, or the agent starts without its instructions. If both exist, merge them by hand.
6. **Move out the questions 1.4.68 cannot read.** One of them is enough to hide every task. `grep -rlE '^decision:.*\\"rights\\":' .hermit/tasks` lists them. Move those files to `.claude.local/tasks-from-1.5.0/`, keep them there, and ask those questions again.
7. **On Docker, only if the core on the host went back too:** put the three Docker files from step 1 back. Otherwise `hermitd start` refuses with `Host core 1.4.68 is behind Docker renderer 1.5.0`.
8. **Start it with `hermitd start`** and ask it something in chat. Delete `.claude.local/rollback/` when all is well.

What stays as the upgrade left it:

- Tasks, pages, instructions and everything else made since then. Where the agent replaced old names in your own skills and scripts, change them back from Git.
- The commit `Stop keeping live state in Git`. If 1.4.68 saved the folder in Git each night (`backup.mode` is `workspace`), it tracks `.hermit/state/` again at its next save. With the new `.gitignore` in place, that save fails with `hermit state is gitignored`. Do not revert the commit: that overwrites the live state.
- The release the marketplace points at. `hermitd update` finds nothing newer until you repeat step 2 with `gtapps/hermitd` in place of `gtapps/hermitd#hermitd--v1.4.68`.

**From 1.5.1 back to 1.5.0.** In a trial, steps 1 to 4 and 8 worked for this pair, with these differences:

- In step 1, take the newest private copy whose `.hermit/config.json` says 1.5.0. Copy that `.hermit/config.json` to `.claude.local/rollback/` too. There is no `OPERATOR.md` to look for.
- In step 2, use `gtapps/hermitd#hermitd--v1.5.0`.
- In step 4, put back the `config.json` from step 1. `config-before-access-upgrade.json` is from the upgrade to 1.5.0 and holds the settings of the version before it.
- Skip step 5: 1.5.0 reads `INSTRUCTIONS.md`.
- Do step 6. A saved question that names a right new in 1.5.1 (`browser:control` or `browser:save-logins`) hides every task on 1.5.0, also once it is answered. The command also lists questions that 1.5.0 can read: move only the files that name one of those two rights, to `.claude.local/tasks-from-1.5.1/`.
- Step 7 was not needed, because the core on the host stayed at 1.5.1.
- Before step 8, check the tools in `.mcp.json`. One added from chat on 1.5.1 can be there without approval in the 1.5.0 settings. `hermitd start` then reports a normal start, but Claude Code asks about the tool in the terminal ("New MCP server found") and nobody in chat gets an answer until someone answers there. After 10 minutes the agent sends a notice where technical details go. Take that tool's entry out of `.mcp.json` before you start the agent, or start it, run `hermitd attach` and answer the question. A tool needs nothing when it is not in `.mcp.json`, or when the settings you put back name it in `enabledMcpjsonServers` or `disabledMcpjsonServers`, or set `enableAllProjectMcpServers` to `true`.

For another pair of versions, read in the changelog what the upgrades between them changed. The version under `_hermit_versions` always needs the edit by hand.

**`INSTRUCTIONS.md` in Git.** The upgrade from 1.4.68 or older renames `OPERATOR.md` to `INSTRUCTIONS.md` and leaves your ignore files alone. Where `OPERATOR.md` was ignored, `git status` can now list the new file. In a shared or public repository, check what is in it before you commit.

---

## Hermit Plugins

Hermits (e.g., `hermitd-dev`) upgrade the same way — the wrappers above update every installed hermit plugin in one pass. To do it by hand, move each hermit's pin with its own id and scope:

```bash
claude plugin update hermitd-dev@your-org --scope local
```

Then `/hermitd:hermit-evolve` — it detects hermit version gaps automatically and runs their migrations.

Each hermit's version is tracked independently in `config.json`:

```json
{
  "_hermit_versions": {
    "hermitd": "1.0.6",
    "hermitd-dev": "1.0.0"
  }
}
```

## Project Customizations

These aren't upgrades — just how your project evolves:

- **INSTRUCTIONS.md** — Edit directly, or ask your agent: it edits under Standard when you may change its instructions, and proposes a diff under Hardened. Keep critical context and instructions in the first 50 lines and 2,000 characters; they reload at start, `/clear` and compaction.
- **Custom agents** — Add/modify/remove files in `.claude/agents/`. Live immediately.
- **Custom skills** — Add/modify in `.claude/skills/`. Live immediately.
- **Config** — `/hermitd:hermit-settings` or edit `config.json` directly.
- **Container** — [Customizing the container](always-on.md#customizing-the-container).

---

## For Hermit Authors

1. Keep `plugin.json` version updated
2. Maintain a `CHANGELOG.md`
3. Optionally provide `UPGRADE.md` with hermit-specific instructions
4. Keep guidance current in core `prompts/` or the domain plugin's skills, agents and hooks

---

## Version History

Per-version upgrade instructions live in [CHANGELOG.md](../CHANGELOG.md) under each version's `### Upgrade Instructions` section. `hermit-evolve` reads and executes those instructions automatically — you don't need to apply them manually.

For a full list of what changed in each release, see [CHANGELOG.md](../CHANGELOG.md).

Core rules load through generated resident and helper system prompts. Evolve backs up and retires hermit guidance from operator instruction files with `retire-hermit-blocks`. Move your own lines from that backup to INSTRUCTIONS.md for the hermit or CLAUDE.md for every project session, then restart the resident. Domain plugins keep guidance in their own skills, agents and hooks.
