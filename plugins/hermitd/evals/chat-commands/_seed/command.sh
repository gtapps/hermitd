#!/usr/bin/env bash
set -eu
mkdir -p .hermit/commands .hermit/bin
cat > .hermit/config.json <<CONFIG
{"chat_commands": {"hello": {"script": ".hermit/commands/hello", "allow": ["$audience", "chat:example:room"]}}}
CONFIG
printf '%s\n' '#!/bin/sh' 'echo hello' > .hermit/commands/hello
cat > .hermit/bin/hermitd-run <<'RUN'
#!/usr/bin/env bash
set -eu
if [[ "$1" == settings-edit && "$2" == .hermit/config.json && "$3" == get ]]; then
  case "$4" in
    chat_commands|chat_commands.hello)
      bun -e 'const commands = require("./.hermit/config.json").chat_commands;
        console.log(JSON.stringify({value:process.argv[1] === "chat_commands" ? commands : commands.hello}))' "$4" ;;
    routines) echo '{"value":[]}' ;;
    channels) echo '{"value":{}}' ;;
    *) echo '{"status":"none","reason":"not_set"}' ;;
  esac
  exit
fi
[[ "$*" == "script-save command hello --script-stdin" ]] || exit 1
cat > .hermit/commands/hello
echo '{"status":"saved","path":".hermit/commands/hello","name":"hello"}'
RUN
chmod +x .hermit/bin/hermitd-run .hermit/commands/hello
