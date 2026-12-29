### Fixed

- A `reauth` reply or sign-in code sent from chat no longer waits unread behind Claude Code's own sign-in menu, which opened in the agent's session when its claude.ai login expired. `/login` is now off in the always-on session; `hermitd docker login` and a separate `claude` still accept it. Set `DISABLE_LOGIN_COMMAND` to `0` in `config.env` to turn it back on.
