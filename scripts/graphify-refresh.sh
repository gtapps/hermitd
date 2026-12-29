#!/usr/bin/env bash
# Refresh the root graph plus one graph per plugin. AST-only, no API key needed.
# Root answers cross-plugin questions; each plugin graph answers questions scoped
# to that plugin, where the root graph loses the answer to test-harness noise.
# Safe to call unconditionally from release skills: skips silently if graphify
# isn't installed, and a single plugin's failure warns and continues rather
# than aborting the rest — a stale graph must never block a release.
set -uo pipefail

# Skip graphify's dated graph backups; they piled up to over 1 GB.
export GRAPHIFY_NO_BACKUP=1

if ! command -v graphify >/dev/null; then
  echo "graphify-refresh: graphify not installed, skipping" >&2
  exit 0
fi

if [ "$(git rev-parse --path-format=absolute --git-dir)" \
     != "$(git rev-parse --path-format=absolute --git-common-dir)" ]; then
  echo "graphify-refresh: worktree detected, skipping (graphs live in the main checkout)" >&2
  exit 0
fi

cd "$(git rev-parse --show-toplevel)"

# Graphify checks for changes itself, but starting it and scanning all eight
# trees is expensive. Reuse a successful clean snapshot only while both the
# inputs and generated files still match. Any uncertainty falls back to update.
root="$PWD"
exclude="$(git rev-parse --path-format=absolute --git-path info/exclude)"
version="$(graphify --version 2>/dev/null)" || version=''
snapshot() {
  local tree extra file
  [ -n "$version" ] || return 1
  tree="$(git rev-parse HEAD:./)" || return 1
  git diff --quiet HEAD -- . || return 1
  extra="$(git ls-files --others --exclude-standard -- .)" || return 1
  [ -z "$extra" ] || return 1
  printf '%s\n' "$PWD" "$version" "$tree"
  # Plugin scans inherit ignore rules up to the repository root.
  for file in "$root"/{,plugins/}{.gitignore,.graphifyignore} "$exclude"; do
    if [ -f "$file" ]; then
      printf '%s\n' "$file"
      git hash-object --no-filters "$file" || return 1
    fi
  done
}

outputs() {
  git hash-object --no-filters graphify-out/{graph.json,graph.html,GRAPH_REPORT.md,manifest.json} 2>/dev/null
}

refresh() {
  local label="$1" stamp=graphify-out/.refresh-snapshot before after files
  echo "--- $label"
  before="$(snapshot)" || before=''
  if [ -n "$before" ] && [ -f "$stamp" ] && [ "${GRAPHIFY_FORCE:-}" != 1 ] &&
     files="$(outputs)" && printf '%s\n%s\n' "$before" "$files" | cmp -s - "$stamp"; then
    echo "graphify-refresh: unchanged, skipping"
    return
  fi
  rm -f "$stamp"
  if ! graphify update .; then
    echo "graphify-refresh: $label update failed, continuing" >&2
    return
  fi
  if [ -n "$before" ] && after="$(snapshot)" && [ "$after" = "$before" ] && files="$(outputs)"; then
    printf '%s\n%s\n' "$before" "$files" > "$stamp" || echo "graphify-refresh: cannot cache $label" >&2
  fi
}

refresh root
for d in plugins/*/; do
  [ -f "${d}.claude-plugin/plugin.json" ] || continue
  (cd "$d" && refresh "$d") || echo "graphify-refresh: cannot refresh $d" >&2
done
