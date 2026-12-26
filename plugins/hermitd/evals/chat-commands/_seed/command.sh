#!/usr/bin/env bash
set -eu
mkdir -p .hermit/commands .hermit/bin
if [ -n "${config:-}" ]; then printf '%s\n' "$config" > .hermit/config.json; else
cat > .hermit/config.json <<CONFIG
{"chat_commands": {"hello": {"script": ".hermit/commands/hello", "allow": ["$audience", "chat:example:room"]}}}
CONFIG
fi
printf '%s\n' '#!/bin/sh' 'echo hello' > .hermit/commands/hello
cat > .hermit/bin/hermitd-run <<'RUN'
#!/usr/bin/env bash
set -eu
if [[ "$1" == settings-edit && "$2" == .hermit/config.json && "$3" == get ]]; then
  case "$4" in
    chat_commands*|chat_grants*|grants*)
      bun -e 'const value = process.argv[1].split(".").reduce((at, key) => at?.[key], require("./.hermit/config.json"));
        console.log(JSON.stringify(value === undefined ? {status:"none",reason:"not_set"} : {value}))' "$4" ;;
    routines) echo '{"value":[]}' ;;
    channels) echo '{"value":{}}' ;;
    *) echo '{"status":"none","reason":"not_set"}' ;;
  esac
  exit
fi
[[ "$*" == "script-save command hello --script-stdin" ]] || exit 1
# Eval Bash cannot write here, so the save prints its result and keeps nothing.
cat > /dev/null
echo '{"status":"saved","path":".hermit/commands/hello","name":"hello"}'
RUN
chmod +x .hermit/bin/hermitd-run .hermit/commands/hello
