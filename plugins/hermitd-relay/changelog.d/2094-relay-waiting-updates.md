### Fixed

- T3 Code refusing `/clear`, access-mode and workspace changes in an idle chat because of background work that was not running. The ACP adapter now stays connected with an empty update every minute, for up to four hours after the last activity. T3's `/clear` starts a new conversation there. Send `!clear` to clear the agent's context
