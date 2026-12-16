# Hermit Doctor — Safe Repairs (`--fix`)

Run exactly `.hermit/bin/hermitd-run doctor-fix .hermit` once, with a Bash timeout of five minutes, then report the JSON result to the operator in their language:

- `done`: relay what `lines` says was repaired, queued or skipped, and what still needs attention, for someone reading on a phone. `exit_code` reflects the findings left after the repairs, not whether the command worked.
- `refused` with `host_only`: this agent runs in a container; the repair runs on its host with `hermitd doctor --fix`.
- Gate refusal (invoked from chat or without a typed `--fix` command): tell the operator to type `/hermitd:hermit-doctor --fix` in a terminal or the Claude app.
- An `error`: relay it; nothing was repaired.
