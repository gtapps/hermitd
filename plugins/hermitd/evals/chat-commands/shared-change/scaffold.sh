#!/usr/bin/env bash
set -eu
config='{"chat_commands":{"$access":1,"hello":{"script":".hermit/commands/hello"}},"grants":{"command:hello":["members"]}}'
. "$(dirname "${BASH_SOURCE[0]}")/../_seed/command.sh"
