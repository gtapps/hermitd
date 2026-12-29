#!/usr/bin/env bash
# One test command for the monorepo: bun run test [slug...] [-- <bun test args>]
# Suites run one at a time, then the shared root tests, under nice.
set -uo pipefail
[ -n "${HERMIT_TEST_NICED:-}" ] || HERMIT_TEST_NICED=1 exec nice -n 10 bash "$0" "$@"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

BUN_TEST_SLUGS=(hermitd hermitd-feed hermitd-connector hermitd-relay)
RUN_ALL_SLUGS=(hermitd-dev hermitd-scribe hermitd-laravel-forge)

usage() {
  echo "usage: bun run test [slug...] [-- <bun test args>]; slugs: ${BUN_TEST_SLUGS[*]} ${RUN_ALL_SLUGS[*]} root; forwarded args need exactly one of: ${BUN_TEST_SLUGS[*]}" >&2
  exit 1
}

is_in() {
  local needle="$1" item
  shift
  for item in "$@"; do [ "$item" = "$needle" ] && return 0; done
  return 1
}

selected=()
forward=()
while [ $# -gt 0 ]; do
  if [ "$1" = "--" ]; then
    shift
    forward=("$@")
    break
  fi
  is_in "$1" "${BUN_TEST_SLUGS[@]}" "${RUN_ALL_SLUGS[@]}" root || usage
  is_in "$1" ${selected[@]+"${selected[@]}"} && usage
  selected+=("$1")
  shift
done
if [ "${#forward[@]}" -gt 0 ]; then
  [ "${#selected[@]}" -eq 1 ] && is_in "${selected[0]}" "${BUN_TEST_SLUGS[@]}" || usage
fi

# Suites in their fixed order, root last; no slugs means every suite.
suites=()
for slug in "${BUN_TEST_SLUGS[@]}" "${RUN_ALL_SLUGS[@]}" root; do
  if [ "${#selected[@]}" -eq 0 ] || is_in "$slug" "${selected[@]}"; then suites+=("$slug"); fi
done

# The core worker count, tests per worker, and the host's test slot count. Core
# normally keeps up to 16 tests in flight: 8 workers x 2 on 8+ cores, else
# up to 4 workers x 4 (Bun 1.5.0 on 12 cores: 8x2 ran in 83s for 784 CPU-s, 4x4 in
# 87s for 775 CPU-s; Bun 1.4.5: 989 MB peak RSS at 8x2, and on a 4-vCPU CI runner
# 4x4 was fastest). One unfiltered core run uses about
# CORE_CORES_PER_RUN cores and CORE_PEAK_RSS bytes at peak, so a host admits as
# many concurrent unfiltered runs as its cores and free memory allow.
# Clear FORCE_COLOR for the capture: bun colorizes console.log values when it is
# set (every Claude Code session exports FORCE_COLOR=3), which would smuggle ANSI
# escapes into the integers.
CORE_CORES_PER_RUN=10
CORE_PEAK_RSS=$((1024 * 1024 * 1024))
# macOS counts only idle pages as free, nearly always under the threshold below,
# so budget by total memory there.
read_host() {
  read -r CORES FREE_BYTES <<EOF
$(env -u FORCE_COLOR bun -e 'const os = require("node:os"); console.log(os.availableParallelism(), process.platform === "darwin" ? os.totalmem() : os.freemem());')
EOF
  SLOTS=$((CORES / CORE_CORES_PER_RUN))
  if (( FREE_BYTES / CORE_PEAK_RSS < SLOTS )); then SLOTS=$((FREE_BYTES / CORE_PEAK_RSS)); fi
  if (( SLOTS < 1 )); then SLOTS=1; fi
}
read_host

# Flags every suite gets: --timeout bounds a hung test, and the concurrency
# caps are a contention budget, since every core file runs its tests
# concurrently (bunfig concurrentTestGlob) and most of them spawn subprocesses.
# Relay's few files mostly wait on timers, so each gets its own worker.
# Forwarded args come last, so they win.
bun_flags() {
  case "$1" in
    hermitd)
      local workers=4 concurrency=4
      # Leave another run's worth of headroom for the rest of the host.
      # With less available, halve the number of subprocess-heavy tests in flight.
      if (( FREE_BYTES < 2 * CORE_PEAK_RSS )); then
        concurrency=2
      elif (( CORES >= 8 )); then
        workers=8
        concurrency=2
      fi
      if (( workers > CORES )); then workers=$CORES; fi
      echo "--parallel=$workers --max-concurrency=$concurrency --timeout=45000"
      ;;
    hermitd-relay) echo "--parallel=4 --max-concurrency=3 --timeout=45000" ;;
    *) echo "--timeout=45000" ;;
  esac
}

run_one() {
  local slug="$1"
  if [ "$slug" = root ]; then
    ( cd "$ROOT" && bun test --parallel=4 --timeout=45000 tests/cross-plugin/ tests/lib/ )
  elif is_in "$slug" "${RUN_ALL_SLUGS[@]}"; then
    ( cd "$ROOT/plugins/$slug" && bash tests/run-all.sh )
  else
    # shellcheck disable=SC2046
    ( cd "$ROOT/plugins/$slug" && CLAUDE_PLUGIN_ROOT="$ROOT/plugins/$slug" bun test $(bun_flags "$slug") ${forward[@]+"${forward[@]}"} )
  fi
}

# Host test slots: several agents on one box queue for unfiltered runs instead
# of multiplying the worker budget. A slot is a symlink to the holder's PID
# (atomic, and works without flock on macOS); a dead holder's slot is reclaimed.
# The path is fixed rather than under TMPDIR, which sandboxed sessions change.
slot=""
SLOT_DIR="${HERMIT_TEST_SLOT_DIR:-/tmp/hermitd-test-slots-$(id -u)}"
claim_slot() {
  local i tick holder waiting=""
  while :; do
    # Checked on every pass: the dir can be cleared from /tmp during a wait.
    if ! mkdir -p "$SLOT_DIR" 2>/dev/null || [ ! -w "$SLOT_DIR" ]; then
      echo "test slot dir $SLOT_DIR unavailable; running without a slot"
      return
    fi
    i=1
    while [ "$i" -le "$SLOTS" ]; do
      if ln -s "$$" "$SLOT_DIR/$i" 2>/dev/null; then slot="$SLOT_DIR/$i"; return; fi
      holder="$(readlink "$SLOT_DIR/$i" 2>/dev/null)"
      if [ -n "$holder" ] && ! kill -0 "$holder" 2>/dev/null; then
        rm -f "$SLOT_DIR/$i"
        continue
      fi
      i=$((i + 1))
    done
    [ -n "$waiting" ] || { echo "waiting for a test slot ($SLOTS in use)"; waiting=1; }
    # Notice a release promptly without retrying ln and readlink on busy
    # slots each time. Dead holders are rechecked about every two seconds.
    for ((tick = 0; tick < 20; tick++)); do
      sleep 0.1
      for ((i = 1; i <= SLOTS; i++)); do
        [ -L "$SLOT_DIR/$i" ] || break 2
      done
    done
    # Memory, and so the slot count, can change while another suite runs.
    read_host
  done
}

LOGDIR=""
overall_rc=0
cleanup() {
  [ -z "$slot" ] || rm -f "$slot"
  [ -n "$LOGDIR" ] || return 0
  if [ "$overall_rc" -eq 0 ]; then rm -rf "$LOGDIR"; else printf "Full test logs: %s\n" "$LOGDIR"; fi
}
trap cleanup EXIT

# Worker, reporter and timeout flags alone still select the whole suite.
# A CI shard can still saturate the host, so --shard also takes a slot.
# Keep the documented file, name and changed-file filters out of the queue.
focused() {
  local arg prev=""
  for arg in "$@"; do
    case "$arg" in
      --path-ignore-patterns=*) ;;
      *.test.ts) [ "$prev" = --path-ignore-patterns ] || return 0 ;;
      -t*|--test-name-pattern|--test-name-pattern=*|--changed|--changed=*) return 0 ;;
    esac
    prev="$arg"
  done
  return 1
}
focused ${forward[@]+"${forward[@]}"} || claim_slot

# One suite streams its own output and exit status.
if [ "${#suites[@]}" -eq 1 ]; then
  run_one "${suites[0]}"
  exit $?
fi

LOGDIR="$(mktemp -d)"
printf "%-32s %-6s %6s\n" "PLUGIN" "RESULT" "SECS"
failed=()
for slug in "${suites[@]}"; do
  start=$(date +%s)
  if run_one "$slug" >"$LOGDIR/$slug.log" 2>&1; then
    result=PASS
  else
    result=FAIL
    failed+=("$slug")
    overall_rc=1
  fi
  printf "%-32s %-6s %5ss\n" "$slug" "$result" "$(( $(date +%s) - start ))"
done

for slug in ${failed[@]+"${failed[@]}"}; do
  echo "--- $slug (last 20 lines) ---"
  tail -20 "$LOGDIR/$slug.log"
done

exit "$overall_rc"
