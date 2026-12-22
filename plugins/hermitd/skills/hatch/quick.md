# Quick setup

Quick asks four core questions covering setup mode, deployment, chat and who the agent serves. Conditional activation and extension questions can add to that count. Collect answers, write config once, draft OPERATOR.md from the scan and Mission answer, then apply voice.

**Entry condition:** Step 1.6 returned `Quick` AND `is_reinit` is `false` (re-init forces Advanced).

## Quick Turn 1. Hermit activation (conditional)

Skip this turn if `detected_hermits` from Step 1.5 is empty. Otherwise use the cached list and the activation question from Step 3 of the Advanced branch. For multiple candidates, list all plus Skip.

Keep the selected entry as `activated_hermit` and pass only its plugin slug in Step 5. On Skip, record no `activated_hermit`.

## Quick Turn 2. Deployment + Chat batch

Quick sends no `agent_name`, `language` or `timezone`. The name and language stay unset; the script stores the machine's zone.

Ask both questions in one `AskUserQuestion` call.

```
questions: [
  // Insert the shared Deployment question from SKILL.md here
  {
    header: "Chat",
    question: "How do you want to communicate with your agent?",
    options: [
      { label: "Telegram", description: "Communicate with your agent via Telegram + Remote Control if available" },
      { label: "Discord", description: "Communicate with your agent via Discord + Remote Control if available" },
      { label: "Claude app (for now)", description: "One-way one-line pushes; a reply in the app loses its context on /clear. Pair Telegram or Discord anytime later." }
    ]
  }
]
```

Record `deployment` (one of `docker` / `tmux` / `interactive`), `channel` (one of `none` / `discord` / `telegram`). Map **"Claude app (for now)" to `none`** for Step 5's `channels` overlay.

`push_notifications` is left at its default (`true`), with no follow-up question. Push is dormant whenever a channel is reachable (the runtime guard in prompts/resident.md sends channel-first) and fires only as fallback when a channel is unreachable or absent.

**Derived values from this turn (used in shared Steps 5 and 9):**
- `permission_mode`: `auto` (same default for both Docker and non-Docker deployments). Generally available to all users across subscription plans and API usage; supported models and provider configuration can vary. If Claude reports it unavailable for the current selection, choose a supported model or run `/hermit-settings permissions` to select another mode.
- Deny pattern profile: Standard (`deny standard`). Applied at Step 9 silently.

## Quick Turn 3. Mission

Run the scan from 5a Phase 1 silently without writing OPERATOR.md. Ask only the Mission question from 5a Phase 3, plus any activated hermit's `OPERATOR-QUESTIONS.md` questions. Collect answers without calling `hatch-config --reinit` or writing config. For "My team" or "My clients", include `"approvals":"team"` in the fresh Step 5 payload and, after config is written, tell the operator what 5a Phase 3 says about team approvals.

Return to Step 5 in `SKILL.md` with one fresh payload. Follow Step 5b and the existing-file guard in Step 5a. Skip Advanced's Focus, Red lines, Ask first and Comms style questions and its approvals re-init call.

## Quick defaults for shared steps

Quick replaces Step 4 entirely and applies these defaults silently at the shared Steps 5-9a (no prompts for these defaults):

| Source | Field | Quick value |
|---|---|---|
| Advanced Phase 3 equivalent | escalation, remote | template defaults (balanced, true) without overrides |
| Advanced 5a Phase 4b equivalent | `voice` | After config and OPERATOR.md, apply Default and render, or adopt an existing `hermit-voice.md`; ask no style question |
| Step 5 (end) | persist hatch options | run `ensure-target` with this run's final `hatch_target` before settings or CLAUDE writes |
| Step 5b | fixed-text localization | run verbatim: generate both translated tables only when `language` is set and not `en`; skip silently otherwise |
| Advanced Phase 4 equivalent | channels.<name>.* | state_dir + enabled + default_chat_id=null |
| Quick Turn 2 channel choice | push_notifications | default (true); don't override |
| Advanced Phase 5 browser equivalent | `browser` | template defaults: enabled, default `agent-browser`; ask no browser question, keep the template transcription default |
| Advanced Phase 5 equivalent | permission_mode, routines | permission_mode = `auto`; routines = morning 08:30 + evening 22:30 |
| Step 7 | .gitignore append | apply silently (per-line idempotent) |
| Step 7a | .worktreeinclude managed block | apply silently (skip if marker already present) |
| Step 7.5 | git init (fresh dirs only) | run `git init` if `git_init_eligible`; omit otherwise |
| Step 8 | plugin permissions (target settings file) | merge silently into `hatch_target` settings file (auto-mode policy ships in the per-session overlay `hermitd-start` renders at boot) |
| Step 9 | deny patterns (target settings file) | Standard (`deny standard`) silently; write to `hatch_target` settings file |
| Step 9b | Fable on a Pro plan | run `fable-off` (not for Docker); pass on its `operator_note` when present |
