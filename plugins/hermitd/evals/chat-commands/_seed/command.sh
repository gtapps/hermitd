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
if [[ "$*" == "settings-edit .hermit/config.json get chat_commands.hello" ]]; then
  bun -e 'console.log(JSON.stringify({value:require("./.hermit/config.json").chat_commands.hello}))'
  exit
fi
[[ "$*" == "script-save command hello --script-stdin" ]] || exit 1
cat > .hermit/commands/hello
echo '{"status":"saved","path":".hermit/commands/hello","name":"hello"}'
RUN
chmod +x .hermit/bin/hermitd-run .hermit/commands/hello
