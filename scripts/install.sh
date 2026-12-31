#!/usr/bin/env bash
#
# hermitd bootstrap.
#
#   curl -fsSL https://gtapps.github.io/hermitd/install.sh | bash
#
# Provisions what a bare box needs (Claude Code, Bun, tmux), registers the
# marketplace and installs the plugin at project scope in the current directory.
# When a controlling terminal is available it then launches Claude Code with
# /hatch after a short countdown (Ctrl+C falls back to printed instructions);
# without one (CI, ssh without -t, provisioning) it prints the instructions.
#
# With `restore <file> <new folder>` it brings an agent back from a file made by
# `hermitd backup create`, for a machine that has nothing installed yet:
#
#   curl -fsSL https://gtapps.github.io/hermitd/install.sh | bash -s -- restore <file> <new folder>
#
# No flags, no prompts by design. Under `curl | bash` the script itself is on
# stdin, so any `read` from stdin would either hang or eat script text — which
# is why the launch redirects claude's stdin from /dev/tty instead.
#
# Kept bash 3.2 compatible: macOS ships bash 3.2 as /bin/bash, so no associative
# arrays, no `readarray`, no `${var^^}`.

set -euo pipefail

MARKETPLACE="gtapps/hermitd"
PLUGIN="hermitd"
PLUGIN_JSON_URL="https://raw.githubusercontent.com/gtapps/hermitd/main/plugins/hermitd/.claude-plugin/plugin.json"
META_URL="https://raw.githubusercontent.com/gtapps/hermitd/main/plugins/hermitd/.claude-plugin/hermit-meta.json"
DOCS_URL="https://github.com/gtapps/hermitd#quick-start"
RESTORE_URL="https://github.com/gtapps/hermitd/blob/main/plugins/hermitd/docs/backup.md#restore"

ORIG_PATH="$PATH"   # the operator's own PATH, before this script adds install folders
PATH_NOTES=""       # installer setup text to show when a new tool is not on ORIG_PATH

# ---------------------------------------------------------------- output ----

say()  { printf '  %s\n' "$*"; }
ok()   { printf '  \033[32m+\033[0m %-12s %s\n' "$1" "$2"; }
work() { printf '  \033[34m>\033[0m %-12s %s\n' "$1" "$2"; }
warn() { printf '  \033[33m!\033[0m %-12s %s\n' "$1" "$2"; }
die()  { printf '\n  \033[31mx\033[0m %s\n\n' "$*" >&2; exit 1; }

# note_path DIR OUTPUT: keep an installer's own output when the folder it
# installed into is not on the operator's PATH, so its setup step reaches them
# verbatim instead of a copy of it here that could drift.
note_path() {
  case ":$ORIG_PATH:" in *":$1:"*) return 0 ;; esac
  PATH_NOTES="$PATH_NOTES$2
"
}

# The first sed keeps what a terminal shows of a line redrawn with carriage
# returns (Bun's download progress bar).
path_notes() {
  [ -n "$PATH_NOTES" ] || return 0
  printf '\n'
  say "Your shell may not find the newly installed tools yet. Their installers said (run any setup step first):"
  printf '\n'
  printf '%s' "$PATH_NOTES" | sed -e "s/.*$(printf '\r')//" -e 's/^/    /'
  printf '\n'
}

# ------------------------------------------------------------- versioning ----

# ver_ge A B -> exit 0 when A >= B. awk rather than `sort -V`, which BSD sort on
# macOS does not reliably provide. Non-numeric trailers are tolerated: awk's
# `+ 0` turns "251 (Claude" into 251.
ver_ge() {
  awk -v a="$1" -v b="$2" 'BEGIN {
    na = split(a, A, "."); nb = split(b, B, ".")
    for (i = 1; i <= 3; i++) {
      x = (i <= na) ? A[i] + 0 : 0
      y = (i <= nb) ? B[i] + 0 : 0
      if (x > y) exit 0
      if (x < y) exit 1
    }
    exit 0
  }'
}

# Pull one "key": ">=X.Y.Z" out of a plugin manifest and reduce it to X.Y.Z.
# No jq dependency: the files are small and keep one key per line.
meta_floor() {
  printf '%s' "$1" \
    | sed -n 's/.*"'"$2"'"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' \
    | tr -cd '0-9.'
}

# ---------------------------------------------------------------- platform ----

detect_platform() {
  local os arch
  os="$(uname -s)"
  arch="$(uname -m)"
  case "$os" in
    Linux|Darwin) ;;
    *) die "Unsupported platform: $os. Linux, macOS and Windows via WSL2 only. See $DOCS_URL" ;;
  esac
  case "$arch" in
    x86_64|amd64) arch="x64" ;;
    arm64|aarch64) arch="arm64" ;;
    *) die "Unsupported architecture: $arch. x64 and arm64 only. See $DOCS_URL" ;;
  esac
  if [ "$os" = "Linux" ] && grep -qi microsoft /proc/version 2>/dev/null; then
    PLATFORM="wsl2-$arch"
  else
    PLATFORM="$(printf '%s' "$os" | tr 'A-Z' 'a-z')-$arch"
  fi
}

# ------------------------------------------------------------------ floors ----

# Read the version floors from the plugin's own manifests: the Claude Code floor
# from plugin.json's native `engines`, the Bun floor from hermit-meta.json, the
# files hermit-evolve and doctor-check.ts also read. A failed fetch is not fatal:
# absent tools are installed at latest, which clears any floor. An already-present
# but stale tool then goes uncaught here: /hermit-doctor reports a stale Bun, and
# hermit-evolve stops on a stale Claude Code.
load_floors() {
  local manifest meta
  CLAUDE_FLOOR=""
  BUN_FLOOR=""
  if manifest="$(curl -fsSL --max-time 20 "$PLUGIN_JSON_URL" 2>/dev/null)"; then
    CLAUDE_FLOOR="$(meta_floor "$manifest" claude-code)"
  fi
  if meta="$(curl -fsSL --max-time 20 "$META_URL" 2>/dev/null)"; then
    BUN_FLOOR="$(meta_floor "$meta" required_bun_version)"
  fi
  if [ -z "$CLAUDE_FLOOR" ] || [ -z "$BUN_FLOOR" ]; then
    warn "floors" "could not read version floors, skipping version checks"
    CLAUDE_FLOOR=""
    BUN_FLOOR=""
  fi
}

# ------------------------------------------------------------ claude code ----

# `|| true` inside the pipeline: with `set -o pipefail` a claude that exists but
# errors (stale npm wrapper, missing node) would otherwise abort the whole
# installer at the assignment below, silently and with no message.
claude_version() { { claude --version 2>/dev/null || true; } | awk '{print $1}'; }

ensure_claude() {
  if ! command -v claude >/dev/null 2>&1; then
    work "claude" "installing..."
    local out
    # Runs before the PATH export below on purpose: Claude Code's installer
    # prints its PATH setup step only when the PATH it inherits lacks its folder.
    if ! out="$({ curl -fsSL --max-time 20 https://claude.ai/install.sh | bash; } 2>&1)"; then
      printf '%s\n' "$out" >&2
      die "Claude Code install failed (installer output above). Install it manually, then re-run: https://code.claude.com/docs/en/setup"
    fi
    export PATH="$HOME/.local/bin:$PATH"
    command -v claude >/dev/null 2>&1 \
      || die "Claude Code installed but 'claude' is not on PATH. Open a new shell and re-run."
    note_path "$(dirname "$(command -v claude)")" "$out"
    ok "claude" "$(claude_version)"
    return
  fi

  local v
  v="$(claude_version)"
  [ -n "$v" ] \
    || die "'claude' is on PATH but 'claude --version' failed. Repair or reinstall Claude Code, then re-run: https://code.claude.com/docs/en/setup"
  if [ -n "$CLAUDE_FLOOR" ] && ! ver_ge "$v" "$CLAUDE_FLOOR"; then
    work "claude" "$v is below $CLAUDE_FLOOR, updating..."
    claude update >/dev/null 2>&1 || true
    v="$(claude_version)"
    ver_ge "$v" "$CLAUDE_FLOOR" \
      || die "Claude Code $v is below the required $CLAUDE_FLOOR and 'claude update' did not move it. Update manually, then re-run: https://code.claude.com/docs/en/setup"
  fi
  ok "claude" "$v"
}

# -------------------------------------------------------------------- bun ----

ensure_unzip() {
  command -v unzip >/dev/null 2>&1 && return
  if [ "$(uname -s)" = "Linux" ]; then
    local sudo=""
    if [ "$(id -u)" != "0" ]; then
      if command -v sudo >/dev/null 2>&1; then
        sudo="sudo"
      else
        warn "unzip" "not installed and no sudo; install it yourself"
        return
      fi
    fi

    work "unzip" "installing..."
    if command -v apt-get >/dev/null 2>&1; then
      $sudo apt-get update -qq >/dev/null 2>&1 || true
      $sudo apt-get install -y unzip >/dev/null 2>&1 || true
    elif command -v dnf >/dev/null 2>&1; then
      $sudo dnf install -y unzip >/dev/null 2>&1 || true
    elif command -v apk >/dev/null 2>&1; then
      $sudo apk add unzip >/dev/null 2>&1 || true
    elif command -v pacman >/dev/null 2>&1; then
      $sudo pacman -S --noconfirm unzip >/dev/null 2>&1 || true
    fi
  fi
  command -v unzip >/dev/null 2>&1 || warn "unzip" "not installed; install it yourself"
}

ensure_bun() {
  local v="" out
  # `|| true`: the assignment follows the final `&&`, so `set -e` applies to it.
  # A bun on PATH that errors (broken shim, missing glibc) would otherwise abort
  # the installer with no output at all.
  command -v bun >/dev/null 2>&1 && v="$(bun --version 2>/dev/null || true)"

  if [ -z "$v" ] || { [ -n "$BUN_FLOOR" ] && ! ver_ge "$v" "$BUN_FLOOR"; }; then
    work "bun" "installing..."
    if ! out="$({ curl -fsSL --max-time 20 https://bun.sh/install | bash; } 2>&1)"; then
      printf '%s\n' "$out" >&2
      die "Bun install failed (installer output above). It needs 'unzip', which minimal images often lack. Install unzip, or install Bun manually, then re-run: https://bun.sh"
    fi
    export BUN_INSTALL="${BUN_INSTALL:-$HOME/.bun}"
    export PATH="$BUN_INSTALL/bin:$PATH"
    v="$(bun --version 2>/dev/null || true)"
    [ -n "$v" ] || die "Bun installed but 'bun' is not on PATH. Open a new shell and re-run."
    note_path "$BUN_INSTALL/bin" "$out"
    # Same re-verification ensure_claude does: an install that exits 0 without
    # replacing a below-floor bun must not be reported as success.
    if [ -n "$BUN_FLOOR" ] && ! ver_ge "$v" "$BUN_FLOOR"; then
      die "Bun $v is still below the required $BUN_FLOOR after install. Install it manually, then re-run: https://bun.sh"
    fi
  fi
  ok "bun" "$v"
}

# ------------------------------------------------------------------- tmux ----

# Best-effort: tmux is only needed for the tmux always-on path. The Docker path
# and `hermitd-start --no-tmux` do not use it, so a box without sudo gets a
# warning rather than a failed install.
ensure_tmux() {
  if command -v tmux >/dev/null 2>&1; then
    ok "tmux" "$(tmux -V 2>/dev/null | awk '{print $2}')"
    return
  fi

  # brew is checked before the sudo gate: it never needs root, so a box with
  # Homebrew but no `sudo` binary should still get tmux.
  if command -v brew >/dev/null 2>&1; then
    work "tmux" "installing..."
    brew install tmux >/dev/null 2>&1 || true
  else
    local sudo=""
    if [ "$(id -u)" != "0" ]; then
      if command -v sudo >/dev/null 2>&1; then
        sudo="sudo"
      else
        warn "tmux" "not installed and no sudo; install it yourself for the tmux always-on path"
        return
      fi
    fi

    work "tmux" "installing..."
    if command -v apt-get >/dev/null 2>&1; then
      $sudo apt-get update -qq >/dev/null 2>&1 || true
      $sudo apt-get install -y tmux >/dev/null 2>&1 || true
    elif command -v dnf >/dev/null 2>&1; then
      $sudo dnf install -y tmux >/dev/null 2>&1 || true
    elif command -v apk >/dev/null 2>&1; then
      $sudo apk add tmux >/dev/null 2>&1 || true
    elif command -v pacman >/dev/null 2>&1; then
      $sudo pacman -S --noconfirm tmux >/dev/null 2>&1 || true
    fi
  fi

  if command -v tmux >/dev/null 2>&1; then
    ok "tmux" "$(tmux -V 2>/dev/null | awk '{print $2}')"
  else
    warn "tmux" "install failed; needed only for the tmux always-on path"
  fi
}

# ------------------------------------------------------------------ plugin ----

install_plugin() {
  # --marketplace adds the marketplace when it is missing and reuses it otherwise.
  work "plugin" "installing at project scope..."
  local out
  if ! out="$(claude plugin install "$PLUGIN" --marketplace "$MARKETPLACE" --scope project 2>&1)"; then
    printf '%s\n' "$out" >&2
    die "Plugin install failed (Claude Code's output above). If it is a git or network error: adding the marketplace clones over git, so this needs 'git' installed and network access to github.com; on macOS a missing Xcode CLT makes git prompt instead of run. Re-run, or install by hand: claude plugin install $PLUGIN --marketplace $MARKETPLACE --scope project"
  fi
  ok "plugin" "hermitd ($(pwd))"
}

# ------------------------------------------------------------- host command ----

# A folder that already holds an agent, such as a clone on a new machine, never runs
# the setup that installs `hermitd`. Install it from the marketplace copy just added.
marketplace_exec() { printf '%s' "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/plugins/marketplaces/hermitd/plugins/hermitd/scripts/hermitd-exec.sh"; }

HOST_COMMAND=""     # "ok" once the `hermitd` command is installed
install_host_command() {
  local exec_sh out=""
  exec_sh="$(marketplace_exec)"
  if [ -f "$exec_sh" ]; then out="$(bash "$exec_sh" hermitd-cli install)" || true; fi
  # It prints OK alone, or one JSON object that says why it did nothing.
  if [ "$out" = "OK" ]; then
    HOST_COMMAND=ok
    ok "hermitd" "$HOME/.local/bin/hermitd"
  else
    warn "hermitd" "command not installed: ${out:-the marketplace copy was not found}"
  fi
}

# ---------------------------------------------------------------- restore ----

# The file is restored before the plugin is installed: the restore wants a new or
# empty folder, and installing at project scope writes in it. Any failure stops here.
restore_agent() {
  [ "$#" = 2 ] || die "Usage: bash -s -- restore <file> <new folder>"
  local file="$1" folder="$2" tool exec_sh next
  [ -f "$file" ] || die "There is no file $file. Pass one that 'hermitd backup create' made."
  # Run, not looked up: macOS has a git that only asks to install the real one.
  for tool in git tar gzip; do
    "$tool" --version >/dev/null 2>&1 || die "$tool is missing. Install it (on macOS: xcode-select --install), then run this again."
  done

  detect_platform
  ok "platform" "$PLATFORM"
  load_floors
  ensure_claude
  ensure_unzip
  ensure_bun
  ensure_tmux

  work "marketplace" "adding $MARKETPLACE..."
  claude plugin marketplace add "$MARKETPLACE" >/dev/null \
    || die "The marketplace could not be added (Claude Code's output above). It needs network access to github.com. Then run this again."
  # One that was here before can be too old to know the command.
  claude plugin marketplace update hermitd >/dev/null 2>&1 || warn "marketplace" "could not be refreshed, using the copy here"
  exec_sh="$(marketplace_exec)"
  [ -f "$exec_sh" ] || die "The marketplace copy was not found at $exec_sh."

  work "restore" "checking and unpacking $file..."
  next="$(HERMITD_INSTALLER=1 bash "$exec_sh" hermitd-cli restore "$file" --target "$folder")" \
    || die "Nothing was restored. The reason and the next step are above."
  cd "$folder"
  # In a subshell, so that its own exit does not skip what to do now.
  ( install_plugin ) || die "The agent is in $(pwd), but the plugin is not. Fix the reason above, then run there: claude plugin install $PLUGIN --marketplace $MARKETPLACE --scope project && bash '$exec_sh' hermitd-cli install"
  install_host_command
  [ "$HOST_COMMAND" = ok ] || die "The agent is in $(pwd), but the hermitd command is not installed. Fix the reason above, then run there: bash '$exec_sh' hermitd-cli install"
  if [ -f docker-compose.hermit.yml ] && ! command -v docker >/dev/null 2>&1; then
    warn "docker" "this agent runs in Docker, which is not installed here. Install it before the start: https://docs.docker.com/engine/install/"
  fi

  printf '\n'
  rule
  path_notes
  printf '%s\n\n' "$next"
  rule
}

# ------------------------------------------------------------ closing block ----

# Credential detection is best-effort. On macOS Claude Code may hold credentials
# in the Keychain rather than on disk, so a false "not logged in" is possible;
# the wording below is written to stay true either way.
has_credentials() {
  [ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}" ] && return 0
  [ -f "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/.credentials.json" ] && return 0
  return 1
}

rule() { printf '  \033[2m%s\033[0m\n' "─────────────────────────────────────────────────"; }

closing_block() {
  printf '\n'
  rule
  path_notes

  if [ -f ".hermit/config.json" ]; then
    if [ -d ".hermit/state" ]; then
      say "Prerequisites set. This folder is already hatched, so update instead:"
      printf '\n'
      say "    .hermit/bin/hermitd-update"
    else
      say "Prerequisites set. This folder is a copy of an agent from Git. Before you"
      say "start it, stop the old one and follow the restore guide:"
      printf '\n'
      say "    $RESTORE_URL"
    fi
    printf '\n'
    rule
    return
  fi

  say "Prerequisites set. Time to hatch your agent:"
  printf '\n'
  if ! has_credentials; then
    say "    claude          # not logged in on this machine? /login first"
  fi
  say "    claude --chrome \"/hermitd:hatch\""
  printf '\n'
  rule
}

# The countdown launch needs two things: /dev/tty must open (no controlling
# terminal in CI / `ssh host 'curl|bash'` / provisioning), and stdout must
# still be a terminal — claude's interactive UI writes to fd 1, so a
# redirected run (`bash install.sh > install.log`, `... | tee`) must take the
# printed fallback instead of streaming a TUI into the file.
can_launch() {
  { : </dev/tty; } 2>/dev/null || return 1
  [ -t 1 ]
}

hatch_countdown() {
  printf '\n'
  rule
  say "Prerequisites set. Time to hatch your agent."
  if [ -n "$PATH_NOTES" ]; then
    say "(PATH setup notes for the new tools follow when this session ends)"
  fi
  if ! has_credentials; then
    say "(you'll be asked to log in first)"
  fi
  printf '\n'
  trap 'printf "\n"; trap - INT; closing_block; exit 0' INT
  printf '  Launching Claude Code in 3… '
  sleep 1; printf '2… '
  sleep 1; printf '1…   (Ctrl+C to do it later)\n'
  sleep 1
  trap - INT
  # Not exec: the installer's PATH step prints after the session ends, as the
  # last thing on screen. Printed before the launch, it scrolls away behind
  # onboarding or sits under the fullscreen TUI.
  local rc=0
  claude --chrome "/hermitd:hatch" </dev/tty || rc=$?
  path_notes
  exit "$rc"
}

# ------------------------------------------------------------------- main ----

main() {
  printf '\n  \033[1mhermitd\033[0m\n\n'
  if [ "${1:-}" = restore ]; then
    shift
    restore_agent "$@"
    return
  fi

  detect_platform
  ok "platform" "$PLATFORM"

  load_floors
  ensure_claude
  ensure_unzip
  ensure_bun
  ensure_tmux
  install_plugin
  if [ -f ".hermit/config.json" ]; then install_host_command; fi

  if [ ! -f ".hermit/config.json" ] && can_launch; then
    hatch_countdown
  else
    closing_block
  fi
}

# Guarded so CI can `source` this file to reuse ver_ge and load_floors without
# re-running the install. Under `curl | bash` BASH_SOURCE is unset and both
# sides resolve to "bash", so the installer still runs.
if [ "${BASH_SOURCE[0]:-$0}" = "$0" ]; then
  main "$@"
fi
