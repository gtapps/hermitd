#!/usr/bin/env bash
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PLUGIN_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

rc=0

bun "$SCRIPT_DIR/skill-structure.test.ts" || rc=$?
bun "$SCRIPT_DIR/hatch.test.ts" || rc=$?

while IFS= read -r f; do
  case "$f" in
    "$PLUGIN_ROOT"/scripts/rc-*.test.ts) bun test "$f" || rc=$? ;;
    *) bun "$f" || rc=$? ;;
  esac
done < <(find "$PLUGIN_ROOT/scripts" -name '*.test.ts' | sort)

exit $rc
