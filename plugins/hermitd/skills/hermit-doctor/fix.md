# Doctor repairs (`--fix`)

Run exactly `.hermit/bin/hermitd-run doctor-fix .hermit` once, with a Bash timeout of five minutes, then report the JSON result to the operator in their language:

- `done`: relay what `lines` says was repaired, queued or skipped, and what still needs attention, for someone reading on a phone. `exit_code` reflects the findings left after the repairs, not whether the command worked.
- `refused` with `host_only`: this agent runs in a container; the repair runs on its host with `hermitd doctor --fix`.
- Gate refusal (invoked from chat or without a typed `--fix` command): tell the operator to type `/hermitd:hermit-doctor --fix` in a terminal or the Claude app.
- An `error`: relay it; nothing was repaired.

In a host terminal, `hermitd doctor --fix` upgrades an outdated Bun installed by bun.sh in the default location or by Homebrew without another prompt. All agents using that installation share the newest version. For other installations, follow the printed instructions. To restore a bun.sh version, replace X.Y.Z in `curl -fsSL https://bun.sh/install | bash -s "bun-vX.Y.Z"` with the previous version.

Doctor runs again on the upgraded Bun. For a host agent, run `hermitd restart` to refresh the watchdog PATH. For Docker, doctor opens a pending review and waits for your answer. Only a yes applies the changes. A rebuild includes its own review. Both the Bun upgrade and the review are skipped without a terminal or during an update.
