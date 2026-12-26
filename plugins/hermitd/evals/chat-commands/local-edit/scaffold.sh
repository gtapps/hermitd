#!/usr/bin/env bash
set -eu
config='{"chat_commands":{"$access":1,"hello":{"script":".hermit/commands/hello"}},"chat_grants":{"example:room":{"command:hello":["operators","members"]}}}'
. "$(dirname "${BASH_SOURCE[0]}")/../_seed/command.sh"
