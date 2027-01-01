### Fixed

- Docker agents that sign in with an API key and use only official channels, such as Discord or Telegram, never received a message while the managed deny floor was on, which is the default. On Team and Enterprise plans the fix also turns on the agent's own channels where no Owner enabled them, unless the organization's own settings take priority. See [how to keep channels off](docs/security.md#managed-deny-floor-in-docker).

  **Operator action required:** only for a Docker agent on an API key that uses only official channels and keeps the managed deny floor on: run `hermitd update` on the host, without `--plugins-only`, to rebuild the image. If the update says it skips a shared user-scope host plugin, run the command it prints first, then `hermitd update` again.
