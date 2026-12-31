# Extension contract

Use the [extension points](#extension-points) to pick where a change belongs, the [public surface](#public-surface) to check which names stay stable and [Turning features off](#turning-features-off) to undo a choice. For a complete example, follow the [weekly client report](build-your-agent.md#weekly-client-report) from project skill through scheduling, verification and handover.

hermitd is built on Claude Code, so Claude Code's own [skills](https://code.claude.com/docs/en/skills), [hooks](https://code.claude.com/docs/en/hooks), [plugins](https://code.claude.com/docs/en/plugins/overview) and [MCP servers](https://code.claude.com/docs/en/mcp) are the first extension points. hermitd adds the ones an unattended agent needs.

---

## Extension points

| Point | Use it when | Where it is documented |
|---|---|---|
| `INSTRUCTIONS.md` and prompt replacement | You want different standing instructions, or a different resident or helper prompt | [INSTRUCTIONS.md](how-to-use.md#instructionsmd), [Replacing the resident prompt](how-to-use.md#replacing-the-resident-prompt) |
| Skills, subagents and plugins | The agent needs a new procedure, a specialist or a packaged set of both | [Build your agent](build-your-agent.md), [Claude Code skills](https://code.claude.com/docs/en/skills) |
| Hooks and hook profiles | Something must happen, or be refused, on every tool call or session event | [Hook profiles](how-to-use.md#hook-profiles), [Hook patterns](build-your-agent.md#hook-patterns), [Claude Code hooks](https://code.claude.com/docs/en/hooks) |
| MCP servers | The agent needs a tool from an outside system | [MCP servers](always-on.md#mcp-servers), [Claude Code MCP](https://code.claude.com/docs/en/mcp) |
| Routines, with prechecks | Work runs on a schedule, and a script can often tell that nothing changed | [Routine authoring](routine-authoring.md) |
| Doctor checks | Your own health check should appear in the doctor report and its notices | [Recipe: doctor checks](#recipe-doctor-checks) below, [`doctor` in the config reference](config-reference.md#top-level-keys) |
| Watches | Work reacts to an outside event or a changed value | [`monitors` in the config reference](config-reference.md#routines), [Relationship to heartbeat and monitors](always-on-ops.md#relationship-to-heartbeat-and-monitors) |
| Mods and chat commands | A chat command should answer without a model turn, or Claude Code's interface should change | [Mods](mods.md), [Your own chat commands](how-to-use.md#your-own-chat-commands) |
| Lab packaging | Several client agents should get the same plugins at a version you pin | [Package your agent for a lab](package-for-a-lab.md) |
| Channels | People talk to the agent on a chat app hermitd does not ship | [Channel plugins](channel-plugins.md) |
| Config | You change a built-in behavior: approvals, budget, browser, transcription, routines | [Configuration reference](config-reference.md), `/hermitd:hermit-settings` |
| Container | The agent's Docker image needs packages, services or network rules | [Customizing the container](always-on.md#customizing-the-container) |
| Evals | You want proof that a customization works before you ship it | [Evals](#evals) below |

### Do it later

| Mechanism | Use it when |
|---|---|
| Routine | Work runs at fixed times and needs the agent's files, skills or chat. A precheck skips the fire at zero tokens when nothing changed. See [Routine authoring](routine-authoring.md). |
| Watch | Work should start when something outside changes. A quiet watch costs zero tokens. See [`/hermitd:watch`](../skills/watch/SKILL.md). |
| Heartbeat | The agent should look over a short checklist every N minutes. See [`heartbeat`](config-reference.md#heartbeat). |
| Later | One reminder at a set time, or a claim to check again ("did the fix hold"). Ask in chat or use `/hermitd:later`. |
| Claude Code [`/loop`](https://code.claude.com/docs/en/scheduled-tasks) | A prompt repeats while one session stays open. It ends with the session. |
| Claude Code [`/schedule`](https://code.claude.com/docs/en/routines) | The work only needs a GitHub repository and should run while the agent's machine is off. Every run is a full cloud session. See [Cloud scheduled tasks](always-on-ops.md#cloud-scheduled-tasks). |

### Recipe: routine prechecks

A routine can name its own script as `precheck`. The script prints `SKIP`, `WAKE` or `HOLD <code>`, and a `SKIP` consumes the fire without waking the agent. The contract, the environment the script gets and a worked example are in [Routine authoring, step 4](routine-authoring.md#the-conversion-checklist).

### Recipe: doctor checks

List your own check scripts under `doctor.checks` in `.hermit/config.json`, then save each script with `.hermit/bin/hermitd-run script-save check <id> --script-stdin` and the script in one quoted heredoc. From chat, adding an entry takes the `code:scripts` right and saving its script is the operator's, because a doctor check runs unattended.

```json
"doctor": { "checks": [
  { "id": "order-export", "script": "tools/checks/order-export.sh", "timeout_s": 10, "tier": "maintainer" }
] }
```

Every doctor run, the scheduled one included, runs the checks side by side with no model and adds one row per check, `custom:<id>`. The script prints one line: `OK [detail]`, `WARN <detail>` or `FAIL <detail>`. A finding reaches the operator once per episode, like a built-in check, and stays silent until it clears. `tier: "maintainer"` keeps it on the technical leg of the notice. The doctor reports `WARN` or `FAIL` even when the script then exits non-zero. A timeout, any other non-zero exit or invalid output reports `warn` with `check failed`. A failing check never counts against an upgrade.

- Print your own fixed wording in the detail, not raw text from an outside system: the agent reads the detail when it writes the notice.
- Keep a check self-contained. Only the listed file is pinned, so a script it calls can change without review.
- A check gets `PATH`, `HOME`, `LANG`, `HERMIT_DIR` and `DOCTOR_CHECK_ID`, plus `CLAUDE_CONFIG_DIR` and `HERMIT_PLUGIN_ROOT` when they are set, never the session's credentials. Read a secret from your own file.
- `timeout_s` is 1 to 20 seconds (default 5), and at most 10 checks run.

### Recipe: react to task events at zero tokens

Task records live in `.hermit/tasks/T-*.md`, and only `task.ts` writes them ([Task records](task-records.md)). A config watch can follow them and run your own script, for example a CRM or ticket sync or a pager, without waking the agent. The watch monitor wakes the agent only for a line on stdout, so the script below prints nothing. It also never exits, because an exit wakes the agent with a `WATCH_MONITOR_ERROR` and restarts the command with a backoff.

Save it as `tools/task-events.sh`:

```bash
#!/usr/bin/env bash
# Runs your sync for every task record that changed. Prints nothing and never exits.
stamp=.claude.local/task-events.stamp
mkdir -p .claude.local
[ -e "$stamp" ] || touch "$stamp"
while true; do
  touch "$stamp.next"
  changed=$(find .hermit/tasks -name 'T-*.md' -newer "$stamp")
  mv "$stamp.next" "$stamp"
  if [ -n "$changed" ]; then
    printf '%s\n' "$changed" | tools/task-sync.sh >>.claude.local/task-events.log 2>&1
  fi
  sleep 15
done
```

`tools/task-sync.sh` is yours. It gets one changed record path per line on stdin and reads the record's frontmatter, for example `status`, `owner` and `waiting_on`. Read the records, never write them. A record can show up twice, so make the sync idempotent.

Add the watch to `.hermit/config.json`:

```json
"monitors": [
  { "id": "task-events", "description": "Sync task changes", "command": "bash tools/task-events.sh", "class": "stream", "enabled": true }
]
```

The watch monitor applies config edits live. Watch commands run on the host, outside the sandbox, at plugin trust. A [review](security.md#script-pins) reads the command and `tools/task-events.sh` before the first run and again when either changes; `tools/task-sync.sh` is not checked. From chat, adding this entry, which belongs to no chat, and later editing the script take the `watch:manage-any` right ([Settings from chat](config-reference.md#settings-from-chat)). `/hermitd:watch status` shows the watch, and `.hermit/state/watch-monitor.runtime.json` shows its restarts. With `inotifywait` installed, `inotifywait -m -q -e close_write,moved_to .hermit/tasks` can replace the polling loop. Pipe its output into your sync and the log, never to stdout.

---

## Public surface

The names below are the contract. Patch releases never break them. A change to a listed name ships only in a minor release, batched with others, after a deprecation notice in the minor release before it, and with an upgrade step that finds and fixes your files ([Upgrade steps](build-your-agent.md#upgrade-steps-that-change-or-remove-what-operators-call)). A setting that does nothing can go without that notice.

Everything else is internal and can change in any release: every other script under `scripts/`, every file under `.hermit/state/`, hook internals and skill text.

`tests/extension-contract.test.ts` reads the lists below and fails when a listed name disappears from the plugin.

### Config keys

Every top-level key in the [configuration reference](config-reference.md#top-level-keys), and the keys its sections document.

### Skills

- `task`
- `task-decide`
- `job`
- `later`
- `brief`
- `watch`
- `heartbeat`
- `reflect`
- `dream`
- `recall`
- `make-me-proactive`
- `proposal-create`
- `hermit-routines`
- `hermit-settings`
- `hatch`
- `hermit-update`
- `hermit-restart`
- `hermit-evolve`
- `hermit-audit`
- `weekly-review`
- `import-agent`
- `docker-setup`
- `docker-customize`
- `docker-security`
- `channel-setup`
- `channel-access`
- `channel-responder`
- `voice-notes`
- `browser`
- `spawn-session`
- `resident-start`

### hermitd-run verbs

Call them as `.hermit/bin/hermitd-run <verb> ...`.

- `task`
- `later`
- `brief-digest`
- `messages`
- `channel-send`
- `settings-edit`
- `backup`
- `browser`
- `watch-poll`
- `mcp-server`
- `eval-workspace`
- `eval-report`
- `mod-install`
- `mod-remove`
- `script-save`
- `access`

### Notice audiences

`channel-send --notice` reads one JSON payload on stdin. These payload keys and flags are the contract:

- `client`
- `maintainer`
- `decision`
- `sensitive`
- `fallback`
- `--task`
- `--routine`
- `--watch`

A notice has two audiences. The `client` part is plain language for the people in the chat the notice belongs to. The `maintainer` part is technical detail (spend, ids, paths, diagnostics) for whoever builds and maintains the agent. Write each part for its reader, without repeating the other. When both parts resolve to the same chat, the script sends them together.

The script picks every destination, so a skill never names a chat:

- The flags `--task <id>`, `--routine <id>` and `--watch <id>` send the `client` part to that task's, routine's or watch's own chat, else where `briefing` messages go, by default the home chat.
- The key `decision` (`{"task":"<id>","generation":<n>}`) asks a pending question of whoever decides it. An admin decision goes where `send.operator_question` says, when someone there may answer it, otherwise to the host. With nothing set it goes to the chat it was requested in when someone there may answer it, otherwise to the host. Any other decision goes to its task's chat with only the `client` text, and is not sent without one.
- The `maintainer` part goes where `send.technical` says, by default Findings on the host (`state/watchdog-events.jsonl`). With `fallback` `primary` it goes where the agent's questions go. With `fallback` `findings` it skips the home chat.
- The key `kind` picks another kind of message, built in or your own (`{"kind":"refunds","client":"..."}`), and [`send`](config-reference.md#access-and-delivery) maps it to chats. A kind the lab has not mapped stays on the host.
- A destination that is off or fails never falls back to another chat.

To have your own skill's proposals asked and decided in a chat rather than by whoever has `answer:proposals-any`, list the skill's apply procedure in `tasks.chat_decided_proposals` and open each proposal with that procedure as `Resume:` and with `Decided-In:`. For an offer nobody asked for, set `Source: auto-detected` and `Routine: <id>`: the script then ignores the chat named in `Decided-In:` and uses the routine's own `chat` when that is a channel's home chat or gets the agent's questions, else the agent's home chat. Whoever has `answer:proposals` there may accept, by default every member. To have scheduled offers decided in another chat, bind the routine to it.

### Helper launch settings (read only)

- `.hermit/state/helper-settings.json`

Core writes this Claude Code settings file when the resident boots. Read it
relative to the agent project, not its Git root. Launchers for independent
sessions can pass the file as `--settings` to avoid starting extra connections
for the resident's configured channel plugins, and to refuse a permission prompt
instead of waiting on it, unless the lab lets helpers wait. It can hold the keys
of the agent's MCP servers under `env`: never print it. Refuse the launch if the file is
unavailable. The file is core-owned; do not write or cache it across launches.

### Hook profiles

- `minimal`
- `standard`
- `strict`

### Routine precheck

- `SKIP`
- `WAKE`
- `HOLD`
- builtin `reflect`
- builtin `doctor`
- builtin `later`
- builtin `dream`

### Doctor check script

- `OK`
- `WARN`
- `FAIL`
- `custom:`

### Watch entries

- `id`
- `description`
- `command`
- `enabled`
- `chat`
- `creator`
- `WATCH_EVENT`
- `WATCH_MONITOR_ERROR`

### Task record frontmatter (read only)

- `id`
- `title`
- `status`
- `requester`
- `owner`
- `due`
- `conversation`
- `waiting_on`
- `result`
- `closed_by`
- `closed_reason`
- `check`
- `dedupe_key`

---

## Turning features off

Use Claude Code's own switches first. They work the same for hermitd as for any plugin.

- **A whole plugin:** `claude plugin disable <plugin>`, or `/plugin disable <plugin>` in a session ([plugin CLI](https://code.claude.com/docs/en/plugins/cli-reference)). Do not disable hermitd itself; disable the domain plugins you don't use.
- **One skill from a plugin:** deny rules such as `Skill(hermitd:browser)` and `Skill(hermitd:browser *)` under `permissions.deny`, so calls with arguments are blocked too ([permission rule syntax](https://code.claude.com/docs/en/permissions#permission-rule-syntax)). `skillOverrides` turns off your own project and user skills, not plugin skills ([skill visibility](https://code.claude.com/docs/en/skills#override-skill-visibility-from-settings)).
- **A tool or an MCP server:** a deny rule such as `WebFetch` or `mcp__<server>__*`.

Then hermitd's own settings, each through `/hermitd:hermit-settings`:

- **Managed browser:** `browser.enabled: false` ([`browser`](config-reference.md#browser)). Claude in Chrome is off unless `chrome` is `true`.
- **Voice-note transcription:** `transcription` ([voice notes](voice-notes.md)).
- **A routine:** `enabled: false` on its entry, or `/hermitd:hermit-routines`.
- **Heartbeat:** [`heartbeat`](config-reference.md#heartbeat).
- **Safety and quality hooks:** a lower [hook profile](how-to-use.md#hook-profiles).
- **Dashboard and other published pages:** [`artifacts`](config-reference.md#artifacts).

---

## Evals

Write evals for your agent's own skills and customizations. Run them before you ship a change to a client and again after every hermitd upgrade or [model change](always-on-ops.md#move-to-a-new-model-and-back). Claude Code's [`claude plugin eval`](https://code.claude.com/docs/en/plugin-evals) runs a plugin's eval suite and scores each case. Package your skills as a plugin, scaffold cases with `claude plugin eval init`, and run the suite from the plugin root. Each run calls the model, so it counts against your plan or API usage.

To run them against a copy of your agent, with its instructions, access rules and a stand-in chat, build a workspace with `hermitd-run eval-workspace`; see [Testing your agent's customizations with evals](agent-evals.md).
