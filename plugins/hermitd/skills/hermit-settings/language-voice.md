# Language, fixed notices and voice

`messages.ts` in this file is `messages` (Commands).

## language

If a value is supplied with the argument, skip locale detection and the question; continue with that value. Otherwise:
Auto-detect the system locale via Bash as a default suggestion.
Ask for the preferred language (e.g. pt, en, es, fr), offering the current value (`get language`) or the detected locale as default.
Run `settings-edit ... set language <value>`.
Then re-sync the two fixed-text tables: the dashboard/proposals chrome (`.hermit/state/artifact-strings.json`) and the script notices sent to the channel (`.hermit/state/messages.json`). Both fall back to English per key.
- New value is **not** `en`:
  1. Emit `artifact-scaffold-strings` (Commands) with arguments `<value> <current-ISO-timestamp>`, translate every `strings` value, and write `.hermit/state/artifact-strings.json`.
  2. Emit `messages.ts scaffold .hermit <value>`, translate each `todo` entry's `en` text (its `note` gives context), write `.hermit/state/messages-draft.json` as `{"language":"<value>","locale":"<BCP 47 tag>","strings":{"<key>":"<translation>"}}`, and run `messages.ts apply .hermit`. Translate again any key it returns under `rejected`.

  In both, keep keys and `{placeholder}` tokens verbatim.
- New value is `en`: delete `.hermit/state/artifact-strings.json` if it exists, and run `messages.ts clear .hermit`.
- Custom wordings are written in the language they were set in. When `messages.ts status .hermit` lists any under `overrides`, ask whether to keep them or drop them (`messages.ts reset .hermit --all`).

## messages

Every `set` or `reset` change needs an approver's Yes in the native permission prompt. On No, stop; never retry or route around it.
The fixed notices scripts send to the channel (watchdog, status reply, budget, denial and login messages) can be reworded per message. `messages.ts list .hermit` gives every key with its English text and any custom wording. Pick the key the operator means, write the new wording in their language, and run `messages.ts set .hermit <key> "<text>"`. A `placeholder_mismatch` reply names the `{placeholder}` tokens the text must keep (they carry times, commands and the `reauth` word the login flow listens for); rewrite and set again. `messages.ts reset .hermit <key>` restores the default. Custom wordings survive upgrades and retranslation; doctor's `message-catalog` check names any an upgrade made unusable.

## voice

The hermit's tone lives in a native Claude Code output style, loaded into the system prompt at session start. `config.json`'s `voice` block is what you own; the `outputStyle` key and, for a custom voice, `.claude/output-styles/hermit-voice.md` are rendered from it — at boot, and immediately when this runs in a terminal.

Picking a built-in is an everyday setting (three sealed values, no text). Writing custom prose raises the native permission prompt: it becomes every future session's system prompt. Both go through `settings-edit`. A No is the operator's answer: never retry or route around it.

- Show the current value first: `settings-edit ... get voice`. If it is unset, say so plainly and add what is actually persisted (`/hermit-doctor`'s `voice-carrier` line reports that, across every scope) — a style the operator picked in `/config` themselves is theirs, and this command would take the key over.
- Ask: "How should I talk to you? (Default / Concise / describe it in your own words)". Describe Concise as it behaves — leads with the result, skips narration, keeps error and security detail in full.
- **Default / Concise** →

  ```bash
  settings-edit ... apply-known voice <default|Concise>
  ```

  `default` is lowercase; the `/config` picker displays "Default" but persists the lowercase literal. Neither writes a file. If a `hermit-voice.md` exists it stays on disk, inert — switching back is one command.
- **Their own words** → write the prose first, then the style (the reverse order is refused — `custom` without prose is invalid):

  ```bash
  settings-edit ... set voice.prose '"<their words>"'
  settings-edit ... apply-known voice custom
  ```

  Use their wording verbatim, or with only mechanical wrapping into instructions-to-yourself form. Keep it about tone, not work context (that's `INSTRUCTIONS.md`), and keep it short — it costs tokens on every API call. When editing an existing custom voice, show the current `voice.prose` and edit that text, not the rendered file.
- **Anything else they name** (`Explanatory`, `Learning`, a style of their own): the hermit doesn't render those. Say so and point at `/config`, which sets `outputStyle` directly — the hermit will report it and leave it alone.
- **Then render it**, terminal turns only: run `voice-render` (Commands).

  Local scope by design, whatever the hatch target: it is the scope `/config` writes and outranks committed settings, and the voice file is gitignored. The op refuses any other target. On a channel-tagged turn **don't run it** — say the change applies at the next restart, the same as an `env` change. Either way the config write already landed.
- Tell the operator it takes effect in the next session — the system prompt is built at session start.
- **Clearing the voice** (`apply-known voice none`) stops the hermit managing the key; it does not undo the last render. Say so: the current style stays until they pick another one here or in `/config`.
- The voice file is a render of `config.json`, so a hand-edit is overwritten at the next boot. If they want to edit prose directly, that is `voice.prose`.
