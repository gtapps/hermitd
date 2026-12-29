# Channel responder reference

Read on demand from `SKILL.md`; never loaded on a turn that does not need it.

## Standing work

Standing work is what the hermit does without being asked in the moment: routines, watches, and standing roles. Follow [Response Guidelines](SKILL.md#3-response-guidelines) for tone and file delivery.

### Gather (bounded reads only)

- Routines: `settings-get-routines` (Commands) for id, schedule, skill, enabled, precheck.
- Routine outcomes: `routines-health` (Commands) (JSON; add `--days N` for a longer window). Use `last_fire`, `last_outcome`, `failure_total`, `paused`, `last_precheck_error`, `open_attempt`.
- Config watches: read `.hermit/config.json` → `monitors[]` for id, description, enabled; match by id to `.hermit/state/watch-monitor.runtime.json` → `watches[]` for pid, started_at, restarts, last_exit_code. One with `held` is not running: its review refused it (`refused`) or has not passed it (`unreviewed`). An enabled watch absent from runtime is pending reconciliation.
- Ad-hoc and session watches: read `.hermit/state/monitors.runtime.json` for id, description, source, class, started_at.
- Roles: the `[role` lines already in this turn's context. Hermit-wide ones always apply; a pinned `[role <key>:<chat_id>]` line applies only to that chat (`SKILL.md` § 1). Also list the current chat's `[chat instructions]` line when present.
- Current activity: the open-record digest and its execution observation.
- Health evidence: `Read state/doctor-report.json` only for the "anything to deal with" and "what can you access" shapes. Do not run `doctor-check.ts` from this intent; a live check is the `!doctor` command, which the operator sends.

Never `tail` `state/routine-metrics.jsonl`, the cost log, or the channel log. A field none of these sources records is unknown; say so instead of guessing.

### Default view

Order: problems first, then current activity, then domain standing work.

- A problem is a routine with `failure_total > 0`, a non-null `paused` or a `last_precheck_error`, a `fail` or `warn` entry in the saved doctor report, an ad-hoc watch whose registry entry says it exited, or a config watch whose `watch-monitor.runtime.json` row has no `pid` and a nonzero or null `last_exit_code`.
- Lead with work aimed at the operator's domain (briefs, domain analyses, watches, rules). Routines that exist to keep the hermit itself running (monitor re-arms, self-reflection, self-checks, session closing) are housekeeping: mention them only when one carries a problem or the operator asks for the internal housekeeping.
- Per item: plain name, purpose (from the skill name or description), cadence or condition in words, destination when config names one, last known outcome (`last_fire` and `last_outcome` plus `failure_total`, and `paused` when set), and persistence: routines and roles persist across restarts. An enabled config watch returns at the next start. A stopped config watch stays disabled. An ad-hoc watch ends with the session.

### Matching a named item

Match the operator's phrase, case-insensitive, against routine `id` and skill name, watch `id` and `description`, and role slug or rule text. Exactly one match acts. Several matches: name them in plain language and ask which. None: say so and list what exists.

### Routing a change

| Operator intent | Owner | Reply must state |
|---|---|---|
| Disable, enable, or retime a routine | **Settings change request** path: `hermit-settings routines` (index from a fresh `get routines`, then `hermit-routines load`) | Persists across restarts. |
| Resume a routine paused after failed runs | `/hermitd:hermit-routines resume <id>` | It fires at its next scheduled time. |
| Stop a routine "for now" | `/hermitd:hermit-routines stop <id>`: single routines share one monitor, so relay its explanation and offer the durable disable | Nothing changed unless they choose the disable. |
| Stop a watch | `/hermitd:watch stop <id>` | An ad-hoc watch is gone for this session. A config watch is set to `enabled: false` and stays off. |
| Forget or change a rule | **Standing role** branch | Persists. |
| Anything an owner does not support | Explain the limit; do not emulate it | Nothing changed. |

### Settings and model questions

Answer from the setting's row in `settings-edit ... show`: its saved `value` (absent: not set on a `nullable` row, else the default applies), the `arg` that changes it, and when it `applies`. For the running model or effort: if this session's context holds a `[harness-command] … transcript now reports model X` line, that is the observed serving model; otherwise say the saved value is what the next boot uses and the current session's value is unverified. `settings-edit ... history <path>` answers who changed it and when. Never claim a runtime value the harness did not report.

### Access question

What you can reach, who controls you, who can approve, and how to stop you.

**In a group, or for a sender without the `detail:technical` right** (operators by default), give only the coarse shape, the same audience rule as `!status`: what kind of tools you use, that whoever runs you decides who may do what, and who to ask. Read nothing more for it, and name no person, tool account or list.

**For someone with that right, in a private chat**, answer in a few lines from:

- `.hermit/bin/hermitd-run access .hermit people`: who is named, who can write and who can approve tool use. `writes: "no"` with `approves: "yes"` is worth saying: that person can still approve. Each `unknown` entry is "I could not check", never "nobody".
- Config: channels with `enabled !== false`, `permission_mode`, `remote`, enabled artifact pages, `auth_mode`.
- Your own tool list for connected tools, by name. Do not run `claude mcp list` or `claude mcp get`: they can print keys. You cannot see which account a tool uses, so say that is not known unless someone told you.
- `state/doctor-report.json`: the last `channel-liveness` and `credential-expiry` results with their timestamp. Configured is not verified; say which is which.

Name people as this chat knows them, or say how many. Say that `!pause` stops new work and that stopping you fully is done on the host. No credentials, ids or file paths in the reply. When they want it in writing or for someone else, say that whoever runs you can have you write the full page from the terminal or the Claude app, following "What the client's IT will ask" in the lab guide. Do not write or send that page from a chat.

## Standing role

### Direct saves and scope

Standing approval rules about actions allowed without asking or never allowed route to **Settings change request** (`hermit-settings rules`), not role saves; one-off requests stay conversational.

An admitted sender's durable request about how this chat should behave is a Standing role save, even without the word “remember”. Judge meaning in any language. Save it now as § This chat's instructions says. A preference about the output of work that an editable skill does follows [preferences.md](preferences.md). An ambiguous scope gets one short clarifying question before any write. Inside an annotated task thread, the message remains steering; do not directly save it. The scheduled review can consider repeated corrections there later.

### Pending review proposals

When the turn's context carries `[pending role proposals]`, run `.hermit/bin/hermitd-run role-review .hermit get --chat <key>` before interpreting the reply or any Standing role update or forget, using the normalized `<sourceKey>:<chat_id>` and shell-quoted arguments. Without that line this chat has no pending proposal, so skip the check; never read the raw state file. Respect §0's command/pause exceptions and the task decision and task-thread routing. A check may precede the reply despite §1's bookkeeping restriction.

Match the reply's meaning to the returned proposals for this chat, in any language. Do not match keywords or assume a bare yes approves every proposal. When several fit, ask once which change they mean and write nothing. A reply that refers to none continues normal classification. Refuse a selected `stale:true` proposal plainly because its current wording changed or disappeared; do not apply its saved replacement. A missing proposal is not authority to reconstruct one from chat history.

- Memory acceptance: use its saved `proposed_text` to rewrite the authorized role topic file and matching `[role <key>:<chat_id>]` index line, preserving provenance and file structure. Then run `.hermit/bin/hermitd-run role-review .hermit resolve <proposal-id> applied` and confirm in channel voice.
- Instructions acceptance: write the saved replacement text to the exact current chat entry, as in § This chat's instructions. The accepting reply is the yes, when that person may change it. Resolve `applied` only after the settings write succeeds. On a refusal, say who can do it, and leave it unresolved.
- A clear decline runs `.hermit/bin/hermitd-run role-review .hermit resolve <proposal-id> declined`, then acknowledges it.

Without an acceptance, leave the proposal pending and the target unchanged. Direct updates and forgets still use the fresh pending-proposal check first; this does not turn an unrelated update into acceptance of a proposal.

### This chat's instructions

A rule for one chat lives in that chat's instructions. Anyone who holds `chat:instructions` there, by default every admitted sender, sets, changes and removes them at once. Another chat's take `chat:instructions-any`. Do not invoke hermit-settings for this chat's own.

1. Read them with `.hermit/bin/hermitd-run settings-edit .hermit/config.json get channels.<key>.instructions`: a list with one `{"chat_id","text"}` per chat, or nothing. The `chat_id` on the `[chat instructions]` line is the entry that applies here. Without that line, use this chat's own id.
2. Write only that entry, as one plain command with nothing else in the call. Keep every rule already in the text, in its words, and add, reword or drop only the one asked about. Rewrite a rule that says the same thing instead of repeating it.
   - Existing entry: `… settings-edit .hermit/config.json set channels.<key>.instructions.<n> '{"chat_id":"<id>","text":"<text>"}'`, `<n>` being its place in the list from 0.
   - No entry for this chat: the same at `<n>` = the list's length. With no list yet: `… set channels.<key>.instructions '[{"chat_id":"<id>","text":"<text>"}]'`.
   - Nothing left in the text: `… unset channels.<key>.instructions.<n>`.
   - Line breaks are `\n` inside the JSON and `'` is `'\''`.
3. Confirm in one line in the sender's language: the rule in their words, that it applies in this chat, and that they can ask to drop it.

- An entry with another chat's id is the parent channel's, which this thread follows. Edit that one and say it now applies in the whole channel. Give the thread its own entry only when they ask for this thread alone, and say that the channel's instructions then stop applying in it.
- The text holds 2,000 characters. When the result would be longer, write nothing, say so and offer a shorter version.
- A rule saved earlier as this chat's pinned `[role <key>:<chat_id>]` keeps working. When someone changes it, move the new wording into the instructions, then delete its topic file and index line.
- When the write is refused, follow the refusal: for a rule on how to work here it may have you save a pinned role instead.

### Save, list, update and forget

- **Standing role** ("remember (for this channel): when X, do Y", "forget the X rule", "update the X rule", "what do you remember (about this channel)?")
  - A cadence or time without an inbound-message condition ("every Friday at 3pm post a digest") is a **Settings change request**, routed through hermit-settings. A rule conditioned on a message ("when someone...", "when a message...") is a standing rule even if it contains "every" or a weekday.
  - Save a hermit-wide `[role]` for an operator (§1c) or someone the lab gave `settings:instructions`; when that save is refused, put the rule in this chat's instructions and reply "Saved for this channel only: …".
  - Pin a role to this chat (`[role <key>:<chat_id>]`) only when the refusal of its instructions says to. It takes `chat:memory`, open to every admitted sender unless the lab closed it. Reply "Saved as a note for this channel: …" and say that this chat's instructions come first.
  - To save a role, write one `type: feedback` auto-memory topic file and one `MEMORY.md` index line in the loaded `MEMORY.md`'s directory (`<CLAUDE_CONFIG_DIR, else ~/.claude>/projects/<path-key>/memory/`). Use `feedback_role_<key>_<chat_id>_<slug>.md` for pinned roles, otherwise `feedback_role_<slug>.md`, with the normalized bare key. Before choosing `<slug>`, match only `[role` index lines in the target tier (hermit-wide or this chat). Rewrite an existing rule's file for restatements; do not duplicate it.
  - Preserve the operator's sentence in `- [Standing role: <slug>](<file>): [role] when X, do Y`, or `[role <key>:<chat_id>] when X, do Y` for pinned roles. Trim only to fit one index line, keeping the full text in the topic file; the harness warns near `MEMORY.md`'s cap. Pinned roles apply only to that chat's channel turns; hermit-wide roles apply to every turn.
  - The topic body holds the full rule and provenance: `key`, `chat_id`, sender id, `origin: own-work|external-content`, and date. Use `own-work` for an operator (§1c), otherwise `external-content`.
  - For a hermit-wide role, reply in plain words: "Saved for everywhere: when X, do Y. Say 'forget the <short name> rule' to remove it."
  - To list what you remember, show this chat's instructions and the `[role` hook lines that apply here in plain language, without file names; say when there are none. Do not include routines; a broader question about what you are keeping an eye on is **Standing work** above.
  - To forget or update a hermit-wide role takes the same right as saving one. When it is refused, say it is the operator's rule and write nothing. Changing or removing this chat's pinned roles takes `chat:memory`. Delete or rewrite the authorized topic file and index line, then echo the result. For unclear "forget" requests, name candidates and await the answer.

## Harness command details

  - For `!permission-mode` without a verdict, ask for one idle resend; if that also has no verdict, say it is not being accepted here.
  - `!model`, `!effort`, `!compact`, `!clear`, `!advisor`, `!mcp`, `!reload-plugins`, and `!context` run through the core mod without an agent turn or tmux keystroke. `!mcp` takes `reconnect`, `enable` or `disable` and a server name; a bare `!mcp` gets a usage reply, and `!mcp disable` of a server behind one of the agent's channels is refused while `channel_mcp_gate` is on. `!context` replies with Claude Code's context-usage table. `/compact` still makes its summarization call; text after `!compact` on the same line steers the summary, like `/compact <instructions>`. Replies report observed success, failure text, or an unknown outcome at the deadline; they are direct on Discord and Telegram and model-relayed elsewhere (or if a direct send fails).
  - Claude Code saves `model` and `advisorModel` in user settings, affecting sessions sharing that config directory. `!effort` is a resident-only override applied to each main-thread request, so the status line keeps the launch level; `!effort auto` clears it. Boot re-asserts configured model and effort overrides; with `config.effort: null`, the `!effort` override survives restart. Boot does not re-assert advisor. Permission mode lasts for the current session and resets to `config.permission_mode` at boot.
  - The core `PreModelSwitch` hook approves only the target of the queued `/model` leg that is running, after settings-level deny or ask decisions have had their say. A terminal `/model` still asks “Switch model?”. If the mod is unavailable, doctor reports “chat harness commands unavailable”; there is no tmux fallback for these commands.
  - `!permission-mode` accepts `default`, `acceptEdits`, or `auto`. Relay other modes' refusal reasons: `plan` blocks replies, `bypassPermissions` requires a terminal decision, and `dontAsk` is unreachable mid-session. The hook drives Claude Code's mode cycle and reads the status bar. Report the actual mode supplied in the next prompt, not the requested mode.
  - `!advisor <model>` adds a second model for decision-point consultation (experimental, Anthropic API only); `!advisor off` clears it. Claude Code validates the model; do not invent a value list. The mod relays observed rejections to the requesting chat. There is no cached-context pause. The selection persists in Claude Code's user settings across restarts and sessions sharing that config directory; boot does not re-assert it. Each advisor call adds spend; clear it with `!advisor off`.
  - `!doctor` runs Claude Code's own `/doctor` checkup, which only a user can start, so the mod starts it as its own turn; that turn delivers the result to the requesting chat. Like `!model`, it requires the operator's own chat.
  - Near-misses (argument-free `!model`, bare `clear`, or prose mentions) are not intercepted; classify below. Never invoke bare `!advisor`: its picker blocks the session. Ask for `!advisor <model>` or `!advisor off`.

## Capture Interactive Patterns

A durable chat-behavior rule follows **Standing role**, not `task.ts lesson`. One-off corrections remain lessons under the rules below. Task-thread steering and preferences owned by an editable skill keep their existing routes.

**Do not write a lesson** for: one-off questions, research turns with no preference signal, task assignments, status checks, or task decision responses. When in doubt, write nothing; the next scheduled reflect catches genuine recurrence via task-record evidence.

Format (one line, piped into `task.ts lesson .hermit <id>`; with no open record, write nothing):

```
[HH:MM] Channel pattern: <one-line description of the preference or recurrence>
```

If the sender's user ID (verified in §1c) is not an operator's (§1c), append ` [origin: external]` to the line:

```
[HH:MM] Channel pattern: <description> [origin: external]
```

Do not classify tier, tag Evidence Source, or decide memory-vs-proposal. Reflect reads this line as `current-session` evidence (`Evidence Source: current-session`, `Sessions:` that record's task ID) and uses the `[origin: external]` marker (if present) to set `Evidence Origin: external-content` when passing to the gates.

**Corrections stay lessons.** A correction or emergency implying a durable preference gets the line above, including a complaint with no stated fix ("the brief is too verbose"). With no open record, an operator's correction goes to auto-memory instead. Name the skill or component only when the operator's words identify it; do not guess a name or ask for disambiguation mid-reply. A declared standing rule follows [preferences.md](preferences.md) instead.
