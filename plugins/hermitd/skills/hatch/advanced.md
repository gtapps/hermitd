# Advanced setup wizard (Step 4)

Collect project preferences in the phases below. Use `AskUserQuestion` for all questions, following the label+description convention in `SKILL.md`.

## Phase 1. Auto-detect (already done in Step 1.5)

Step 1.5 gathers scope and sibling metadata. Language and timezone choices follow below.

## Phase 2. Identity

**4a. Agent name**. Ask with `AskUserQuestion` (header: "Agent name"). Options: **Atlas** / **Hermit** / **Skip**, plus Other for a custom name.

- If "Skip" or Other left blank: record as `agent_name: null`
- Otherwise: record the selected or typed value as `agent_name`

**4b+4c. Language + Timezone**. Batch both in one `AskUserQuestion` call (header: "Language" / "Timezone"). Language offers **Match what I write** / **en** / Other. Timezone offers **This machine's zone** / **UTC** / Other.

- "Match what I write" omits `language`; "This machine's zone" omits `timezone`. Record any other selected label or Other free-text as the value.

## Phase 3. Behavior (AskUserQuestion batch, 2 questions)

Ask both in a single `AskUserQuestion` call (the option marked `(default)` is the Recommended pre-selection):

| Header | Question | Options (`label`: description) |
|---|---|---|
| Autonomy | How autonomous should your assistant be? | `Balanced`: act on routine tasks, escalate significant changes (default) / `Conservative`: ask before most non-trivial actions / `Autonomous`: proceed unless blocked, minimize interruptions |
| Remote ctrl | Enable remote control via claude.ai/code? | `Yes`: connect from claude.ai/code or phone (default) / `No`: local terminal only |

Record: `escalation` (conservative/balanced/autonomous), `remote` (true/false).

## Phase 4. Channels (AskUserQuestion, single question)

```
questions: [
  {
    header: "Channels",
    question: "How do you want to communicate with your agent?",
    options: [{ label: "Telegram", description: "Communicate with your agent via Telegram" }, { label: "Discord", description: "Communicate with your agent via Discord" }, { label: "Claude app (for now)", description: "One-way one-line pushes; a reply in the app loses its context on /clear. Pair Telegram or Discord anytime later." }]
  }
]
```

- **If Claude app (for now):** record `channels: {}`. Proceed to Phase 5.
- **If Discord or Telegram:** create a channel entry under the `channels` object (e.g., `channels.discord`). Boot script maps the key to the full plugin identifier.
- Channel plugins require Bun; `/hermitd:channel-setup` guides bot creation, credentials and pairing, with Other for conforming third-party plugins. After saving the preference to `config.json`, note:

  > **Channel preference saved.** Activation depends on how you run the agent:
  >
  > - **Docker (always-on):** `/hermitd:docker-setup` pairs during first run. For channels or tokens added later, run `hermitd setup channel-setup` from the host. The wizard tells you when to start or restart in your terminal and continues with pairing.
  > - **tmux (always-on, host):** type `/hermitd:channel-setup start` to set the token, start the agent, and pair.
  > - **Interactive (just trying it):** run `/hermitd:channel-setup` for token + pairing, then restart with `claude --channels plugin:<channel>@claude-plugins-official` so the channel is active in your session.
  > - Full guide: https://code.claude.com/docs/en/channels

## Phase 5. Deployment (AskUserQuestion batch, 4 questions)

The Visibility question uses the scope-derived `hatch_target` to recommend an option. Place the recommended option at index 0 with `(recommended)` in the label so the recommendation is clear:

- If `hatch_target == "local"` (scope=local or scope=user): `.local files` is position 0 with `(recommended)`.
- If `hatch_target == "committed"` (scope=project): `Committed files` is position 0 with `(recommended)`.

```
questions: [
  // Insert the shared Deployment question from SKILL.md here
  {
    header: "Permissions",
    question: "Permission mode for Claude Code?",
    options: [
      { label: "auto", description: "**Default.** Classifier-reviewed autonomy. Each action is reviewed before it runs. Generally available to all users across subscription plans and API usage; supported models and provider configuration can vary. If Claude reports it unavailable for the current selection, choose a supported model or another permission mode." },
      { label: "acceptEdits", description: "Auto-approve file edits, prompt for shell commands. Good balance if auto is unavailable on your plan." },
      { label: "default", description: "Prompt for permission on first use of each tool" },
      { label: "bypassPermissions", description: "No permission prompts. Opt-in for fully unattended Docker-isolated hermits that cannot tolerate any pause." }
    ]
  },
  {
    header: "Routines",
    question: "Set up morning and evening routines? (morning brief reviews priorities, evening summarizes the day)",
    options: [
      { label: "Yes", description: "Morning at 08:30, evening at 22:30 (default)" },
      { label: "No", description: "No scheduled routines" }
    ]
  },
  {
    header: "Visibility",
    question: "Where should project setup files live? (hook permissions, deny patterns, agent-created skills/agents)",
    // Build options with recommended at index 0 based on hatch_target:
    // When hatch_target == "local":
    //   options: [
    //     { label: ".local files (recommended)", description: "Gitignored and personal. Plugin installed at <scope> scope." },
    //     { label: "Committed files", description: "Shared with teammates. Override scope-derived default." }
    //   ]
    // When hatch_target == "committed":
    //   options: [
    //     { label: "Committed files (recommended)", description: "Shared with teammates. Plugin installed at project scope." },
    //     { label: ".local files", description: "Gitignored and personal. Override scope-derived default." }
    //   ]
  }
]
```

Substitute `<scope>` with the actual `core_install_scope` value.

Record the operator's Visibility choice as `hatch_target` (overrides scope-derived default if different).

After Phase 5's four questions, make a second `AskUserQuestion` call with these three questions:

- **Browser:** "Enable the agent's own managed browser?" Options: "On (recommended)" (public pages without your laptop) / "Off" (decline the managed browser). Record `browser.enabled`.
- **Transcription:** "Transcribe voice notes on this machine?" Options: "On (recommended)" / "Off". Record the boolean as `answers.transcription`, which overlays `transcription.enabled`.
- **Default browser:** "Which browser should tasks use by default?" Options: "Managed browser (recommended)" (`browser.default: agent-browser`) / "Claude in Chrome" (`browser.default: chrome`, also set `chrome: true`, requires Claude login). Do not switch after a failure.

Record: `permission_mode` (auto/acceptEdits/default/dontAsk/bypassPermissions/plan). `plan` and `dontAsk` (denies every tool not in `permissions.allow`, so it needs a curated allowlist) can be typed via Other.

If the operator chose Yes for routines, use the config defaults (`active_hours.start = 08:00`, `end = 23:00`) to derive morning = `08:30` and evening = `22:30`. Add to `routines` array:

- `{"id":"hermitd:morning","schedule":"30 8 * * *","skill":"hermitd:brief --morning","enabled":true}`
- `{"id":"hermitd:evening","schedule":"30 22 * * *","skill":"hermitd:brief --evening","enabled":true}`
- **Routines auto-register only on always-on launches via `hermitd-start.ts`** (one persistent routine monitor with CronCreate fallback if the first tick never lands). Interactive users who want routines active in interactive mode must run `/hermitd:hermit-routines load` themselves. Mention this once at the end of hatch if the operator is running interactively.
- Keep the template's `"precheck": "reflect"` on the reflect routine: it is the wake gate, and it is what keeps a day with nothing to reflect on from waking the session at all.
- If the operator wants a custom routine beyond the morning/evening defaults, point them at [Routine Authoring](../../docs/routine-authoring.md) for the cost-conscious authoring pattern (scoped skill, haiku pin, a `precheck` wake gate with its optional `precheck_timeout_s`) rather than hand-deriving it.

Return to Step 5 in `SKILL.md` with the collected answers and final `hatch_target`.
