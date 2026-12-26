---
name: relogin
description: "Renew the hermit's own Claude credential (token or claude.ai sign-in, per `auth_mode`) before it expires: step by step at the terminal, or from chat by asking where the lab sends sign-in requests. Activates on messages like 'relogin', 'renew my login', 'reauth', 'the login is expiring', or when doctor's credential-expiry check flags the Claude credential."
---

# Relogin

Renews this hermit's Claude credential. Someone opens a link, signs in and gives back a code; the script installs the result and the hermit restarts. An already expired login is the watchdog's work: it runs the same request without a model.

**Never run `/logout`.** Renewal does not need it, and it resets first-launch state, after which the setup wizard demands a login and refuses the env token.

## Preflight

```
bun ${CLAUDE_PLUGIN_ROOT}/scripts/setup-token-mint.ts status
```

- `auth_mode: external` → an API key or cloud provider owns this credential. Nothing here renews it; say so and stop.
- `pending: true` → a sign-in is already staged and applies at the next restart. Don't start a second one.
- `in_progress` non-null → a renewal is already running. Don't start a second one.
- Otherwise continue. `auth_mode: login` renews about every 30 days, `token` about yearly.

Then take the path for where this request came from.

## From a chat, a routine or a wake

```
bun ${CLAUDE_PLUGIN_ROOT}/scripts/setup-token-mint.ts ask
```

The lab decides which chats get the request (`send.agent_login`) and who may answer it (the `agent_login` action). The script asks there, reads the reply and the code itself, installs the credential and restarts the hermit. The link and the code never pass through you, so do not ask for them, repeat them or act on a "reauth" reply or a code you see in a chat.

- `asked` → if this chat is one of `chats`, say nothing more: the request is already there. In any other chat, say only that the request went to the people who handle the agent's sign-in, without naming the chat.
- `host_only` → no chat gets this request. Say that signing the agent in is done on the machine it runs on. Do not suggest that someone was told.
- `not_delivered` → the request reached no chat. Say so plainly, and that signing the agent in can be done on the machine it runs on. Do not suggest that someone was told.
- `in_progress` → a request is already open. Say so and stop.

## At the terminal

```
bun ${CLAUDE_PLUGIN_ROOT}/scripts/setup-token-mint.ts start
bun ${CLAUDE_PLUGIN_ROOT}/scripts/setup-token-mint.ts await-url
```

Show the `url`: one line, the link, and that you need the code it gives. The link is one-time and short-lived, so start only when the person is ready. With the code:

```
bun ${CLAUDE_PLUGIN_ROOT}/scripts/setup-token-mint.ts submit-code "<code>"
bun ${CLAUDE_PLUGIN_ROOT}/scripts/setup-token-mint.ts await-token-and-install
```

This prints `{ok, expires_at}`; the credential itself never reaches you. If a step fails, run `abort`, say plainly that nothing changed, and offer to try again.

The new credential takes effect when the process restarts, and that ends this session. So first confirm that the sign-in worked and when the next renewal is due. When the result has `account_changed: true`, add that the agent restarts as a fresh conversation on the new account, and if `live_helpers` is not empty, name those helpers and say they stall at their next message until someone answers their account prompt. Then, as the last act:

```
bun ${CLAUDE_PLUGIN_ROOT}/scripts/setup-token-mint.ts finish
```

## Notes

- In `login` mode the sign-in goes to a staging folder and the watchdog moves it into place inside the restart, where no session refreshes the file underneath it.
- A token's expiry is kept in `state/setup-token.json`; a login's is the `loginExpiresAt` that `claude auth status` reports. Doctor's `credential-expiry` check warns 3 days ahead.
- Setting `auth_mode` records which credential the hermit should use. Nothing changes until someone signs in with it.
