# Quality gate, artifact authorization and Fable access

## quality-gate


**Interactive (terminal) turn:** Ask the operator via `AskUserQuestion` to pick a tier. Show the current value in brackets if `get quality_gate.tier` returns one.

Prompt: *"Quality-gate tier for accepted-proposal auto-implementations. Controls whether `/simplify` (cleanup pass) runs at step (e.5) of [the shared apply procedure](../proposal-create/apply.md)."*

Options:
- **Budget** (default; recommended): `/simplify` never runs. Cheapest. No post-implementation cleanup.
- **Balanced**: make an inline RUN/SKIP decision on each implementation from the proposal category and touched files (no subagent) — RUN triggers `/simplify`, SKIP doesn't. Costs one `/simplify` run when the decision is RUN.
- **Quality**: `/simplify` runs on every implementation, no judgment. One `/simplify` run per implementation.

Run `settings-edit ... set quality_gate.tier <chosen>` (creates the `quality_gate` object if missing; a legacy `enabled` sibling is preserved untouched — skill behavior reads `tier` only).

**Channel-tagged turn:** send the same prompt via the channel reply tool with the three tiers numbered (Budget/Balanced/Quality, same descriptions as above), AND queue a pending task input decision per [channel-responder/questions.md](../channel-responder/questions.md), using purpose input and admin authority: `options: ["budget", "balanced", "quality"]`, `authority: admin`, `decision.resume: "/hermitd:hermit-settings quality-gate --answer {answer}"`. If invoked as `quality-gate --answer <tier>` (channel-responder resolving that entry), skip the ask and run `settings-edit ... set quality_gate.tier <tier>` directly, then confirm via channel.

Note: if you commit autonomous-implementation diffs through a skill that already runs `/simplify` before committing, consider **Budget** — any non-Budget tier here would run the cleanup pass twice per committed implementation.

## artifact-authorization

This records a decision only — it never runs `apply-settings.ts` and never touches a settings file from this session. A channel reply may only flip hermit config, never permissions (auto-mode classifier invariant); the actual grant is applied by `hermitd-start`'s boot-time `applyArtifactGrant`, outside any session.
Ask: "This agent publishes pages via Claude Code's Artifact tool. Unattended sessions can't answer a permission prompt, so authorize publishes now, or bank the first publish of each enabled page yourself instead?
  1. Authorize — grant applied automatically at next boot
  2. Bank first publishes — you publish the first version of each page now; refreshes then reuse the same URL
[current: <`get artifacts.publish_authorized` value>]"
On answer "Authorize" (or "on"/"yes"): run `settings-edit ... set artifacts.publish_authorized true`. Reply: "Recorded: artifact publish authorized. The grant (permissions.allow `Artifact`) is applied automatically at next boot — `hermitd stop` then `hermitd-start` to apply now. No settings files were modified from this session."
On answer "Bank first publishes" (or "off"/"no"/"decline"): run `settings-edit ... set artifacts.publish_authorized false`. Reply: "Recorded: publishing declined. The standing permission is removed at the next boot from every settings file this install wrote it to, not from this session. An undecided (`null`) flag leaves an existing entry alone. First publish of each enabled page must happen in an attended session (`docs/artifacts.md` § refresh procedure); refreshes then reuse the same URL without prompting."
**Channel-tagged turn:** send the same prompt via the channel reply tool with the two options numbered, AND queue a pending task input decision per [channel-responder/questions.md](../channel-responder/questions.md), using purpose input and admin authority: `options: ["authorize", "bank first publishes"]`, `authority: admin`, `decision.resume: "/hermitd:hermit-settings artifact-authorization --answer {answer}"`. Note in the message that "Bank first publishes" still needs a terminal session later to do the banking itself — only the decision travels over the channel.
**Channel re-entry:** if invoked as `artifact-authorization --answer "<label>"` (channel-responder resolving a task input decision opened by `hermit-evolve`'s Step 10 deferred-migration relay), skip the Ask above and match `<label>` case-insensitively by prefix against `Authorize` / `Bank first publishes`, then run the matching `settings-edit` command and reply exactly as above. This branch is deliberately channel-reachable — the flag is a decision record, not a permission — so it does not raise the native prompt the rest of `artifacts.*` policy sits behind.

## fable

Fable needs paid usage credits on a Pro plan, and Claude Code asks about them in a dialog that chat cannot answer. `off` keeps the agent, its helpers and its subagents in this folder off Fable; `on` gives Fable back. An operator's request in chat or at the terminal is enough for either. Run the script and tell the operator what its JSON says; never edit the setting by hand.

**off:** run `fable-off` (Commands).
- `applied`: the agent is kept off Fable. A subagent that asks for Fable runs on another model.
- `already_off`: the agent was already kept off Fable. Nothing changed.
- `list_exists`: `files` already say which models are allowed. That is the operator's list, so leave it and name the file.
- `fable_configured`: `files` name Fable as a model. Ask whether to change those first, then run `fable-off` again.
- `settings_unreadable`: name the files that need fixing.

**on:** run `fable-on` (Commands).
- `applied`: Fable is available again, and an upgrade does not take it away. On a Pro plan, tell the operator that using it can open a question about paid credits, which someone has to answer at the terminal or in the Claude app.
- `not_set`: the agent was not kept off Fable here.
- `operator_list`: the list in `.claude/settings.local.json` is the operator's own, so leave it and ask what they want in it.
- With `still_limited_by`, those files also limit the models. Name them.
