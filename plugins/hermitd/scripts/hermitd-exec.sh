#!/usr/bin/env bash
# Plugin-side dispatcher for hermit lifecycle scripts.
# Usage: hermitd-exec.sh <name> [args...]    e.g. hermitd-exec.sh hermitd-start --no-tmux
#
# Maps a logical script name to its implementation file and runtime. This lives
# in the plugin (auto-refreshed by /plugin update) so the operator-resident
# bin/ shims never embed the language a script happens to be written in —
# future runtime changes need no wrapper refresh.
# Upgrade and evolve verbs hand off to the loaded core when it is pinned,
# stay on this copy when the loaded core is unpinned, and hand off to the
# highest-ranked pin when no loaded root is fresh.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
NAME="${1:?Usage: hermitd-exec.sh <script-name> [args...]}"
shift
# Tolerate legacy callers that pass filenames instead of logical names.
NAME="${NAME%.ts}"

# NAME must be a bare script basename — reject path separators and traversal so a
# permission glob that spans '/' can't drive this into an arbitrary .ts outside scripts/.
case "$NAME" in
  ""|*/*|*..*)
    echo "[hermit] Invalid script name: '$NAME'" >&2
    exit 1
    ;;
esac

# Resolve bun explicitly rather than trusting PATH. Generated watchdog units
# (systemd user service, launchd agent, cron) run with an environment that need
# not carry bun's install dir, and a bare `exec bun` there exits 127 on every
# tick with nothing to distinguish it from any other failure. This file ships via
# /plugin update, so the probe repairs installs whose unit was baked before the
# PATH fix landed — the case that needs it most is a dead hermit whose watchdog is
# also dead, where there is no live session to run a repair in.
resolve_bun() {
  if command -v bun >/dev/null 2>&1; then
    command -v bun
    return 0
  fi
  if [ -n "${BUN_INSTALL:-}" ] && [ -x "$BUN_INSTALL/bin/bun" ]; then
    echo "$BUN_INSTALL/bin/bun"
    return 0
  fi
  for candidate in "${HOME:-}/.bun/bin/bun" /usr/local/bin/bun /opt/homebrew/bin/bun; do
    [ -x "$candidate" ] && { echo "$candidate"; return 0; }
  done
  return 1
}

case "$NAME" in
  upgrade-*|evolve-*)
    if lookup_bun="$(resolve_bun)" &&
       target="$("$lookup_bun" "$SCRIPT_DIR/lib/core-pin.ts" pinned-root </dev/null 2>/dev/null)" &&
       [ -n "$target" ] &&
       target="$(cd -P -- "$target" 2>/dev/null && pwd -P)" &&
       config_dir="$(cd -P -- "${CLAUDE_CONFIG_DIR:-${HOME:-}/.claude}" 2>/dev/null && pwd -P)" &&
       [[ "$target" == "${config_dir%/}/plugins/cache/"* ]] &&
       [ "$target" != "$(cd -P -- "$SCRIPT_DIR/.." && pwd -P)" ] &&
       [ -f "$target/scripts/hermitd-exec.sh" ] &&
       { [ -f "$target/scripts/$NAME.ts" ] || [ -f "$target/scripts/$NAME.sh" ]; }; then
      manifest_name="$(grep -o '"name"[^,]*' "$target/.claude-plugin/plugin.json" 2>/dev/null | head -1 | cut -d'"' -f4 || true)"
      if [ "$manifest_name" = "hermitd" ]; then
        exec bash "$target/scripts/hermitd-exec.sh" "$NAME" "$@"
      fi
    fi
    ;;
esac

if [ -f "$SCRIPT_DIR/$NAME.ts" ]; then
  BUN_BIN="$(resolve_bun)" || {
    echo "[hermit] bun not found on PATH or in the usual install locations." >&2
    echo "[hermit] Install: curl -fsSL https://bun.sh/install | bash" >&2
    exit 127
  }
  # On a host these two read the project's .env files themselves (lib/project-env.ts): Bun
  # loading them first would hide which values the launcher set. They also skip the project's
  # bunfig.toml, which can preload code. A container keeps Bun's own loading.
  case "$NAME" in
    hermitd-start|hermitd-watchdog)
      if [ ! -e /.dockerenv ] && [ ! -e /run/.containerenv ] && [ "${container:-}" != docker ]; then
        exec "$BUN_BIN" --config=/dev/null --no-env-file "$SCRIPT_DIR/$NAME.ts" "$@"
      fi
      ;;
  esac
  exec "$BUN_BIN" "$SCRIPT_DIR/$NAME.ts" "$@"
elif [ -f "$SCRIPT_DIR/$NAME.sh" ]; then
  exec bash "$SCRIPT_DIR/$NAME.sh" "$@"
fi

# A missing script is far more often a stale plugin clone (this dispatcher predates
# the requested command) than actual corruption — so report the resolved version and
# point at an update, not a reinstall (a reinstall of the same stale clone wouldn't help).
VER="$(grep -o '"version"[^,]*' "$SCRIPT_DIR/../.claude-plugin/plugin.json" 2>/dev/null | head -1 | cut -d'"' -f4 || true)"
echo "[hermit] $NAME not found in $SCRIPT_DIR (.ts or .sh)" >&2
echo "[hermit] Plugin v${VER:-unknown} may predate this command. Update it:" >&2
echo "[hermit]   hermitd update" >&2
exit 1
