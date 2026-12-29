# Answering task waits

## Already-done items

A clear reply applies only to records explicitly named by this chat's preceding already-done message. Never guess targets from the store. Use the record's normal `close` or `cancel` command with `--chat <key> --user <sender-id>` and reason `already done`. A refusal is final for this turn: do not bypass pending consent or a decider check. No approval is implied by clearing a stale reminder. Reply once without internal ids.

## Answering a wait

Map the reply by its meaning, in any language; do not match keywords. Pass yes, no, a number, an option label or `later` to `.hermit/bin/hermitd-run task answer .hermit [<task-id>] --chat <key> --user <sender-id> --reply '<token>'`, alone in its call. If auto mode denies it, do not switch to another form: say the answer was not recorded and ask the sender to answer again in this chat. Omit id when the sender did not identify a record; the script owns matching and cross-chat isolation.

A bare deferral ("ask me later") is `later`: the script takes it when the decision offers that option, else returns `none/no_match` and the decision keeps waiting. A conditional reply ("yes, after Friday") is not a verdict: record nothing, say what you understood, leave it waiting.

On `match`, use the recorded answer and `resume` to continue the owning procedure. Your reply names the decision and the answer recorded, so the sender can correct a misread one. A verdict with `closed` means the record is already closed, so close nothing; `next` names the step that follows. Otherwise close a question-only record as [questions.md](questions.md) describes. Input "no" is an answer, not cancellation. Consent "no" dismisses the proposal. Result acceptance closes only the matching revision. On `ambiguous`, ask once using returned choices; change nothing. If the reply already named exactly one returned choice by title or meaning, answer again once with that choice's id instead of asking. On `refused` (`not_decider`), leave it open and say who can answer: the groups `open_to` names, or its decider or an admin when it names none. An admin can open it to more people. A task command that returns `not_allowed` is the same kind of refusal: change nothing and say who may, from its `open_to`. On `refused` (`asked_elsewhere`), leave it open and say it is answered where it was asked, or by the owner on the host, without naming that chat. On `stale`, reload the current record; do not replay against the new generation. On `none/no_pending`, continue normal classification; `none/no_match` leaves state unchanged. Never clear a typed wait or act on its answer through a different verb.

Never pass `--local` on a channel turn. Terminal callers use `task answer .hermit <id> --local --reply yes`; on a chat turn the settings hook denies it.
