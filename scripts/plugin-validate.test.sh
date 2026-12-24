#!/usr/bin/env bash
# Exercise the CI gate with the installed Claude Code and a disposable core.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

root="$(mktemp -d)"
trap 'rm -r "$root"' EXIT
export CLAUDE_CONFIG_DIR="$root/config"
core="$root/plugins/hermitd"
mkdir -p "$CLAUDE_CONFIG_DIR" "$core/tests"
cp -R plugins/hermitd/{.claude-plugin,hooks,mod} "$core/"
# The full hooks manifest references core scripts, so isolate its module.
echo '{"modules":["../mod/register.ts"]}' > "$core/hooks/hooks.json"
for i in {1..100}; do
  printf '// %090000d\n' 0 > "$core/tests/$i.test.ts"
done

expect_failure() {
  local output expected
  if output="$(bash scripts/plugin-validate.sh "$root" 2>&1)"; then
    echo "Expected failure containing $1" >&2
    exit 1
  fi
  for expected in "$@"; do
    grep -Fq "$expected" <<<"$output" || { echo "$output" >&2; exit 1; }
  done
}

bash scripts/plugin-validate.sh "$root"
printf '\nconst broken: number = "wrong";\n' >> "$core/mod/register.ts"
expect_failure 'plugins/hermitd: mod/register.ts:' 'plugins/hermitd/mod: register.ts:' 'error TS2322'
cp plugins/hermitd/mod/register.ts "$core/mod/register.ts"

echo 'const broken: number = "wrong";' > "$core/mod/tests/broken.test.ts"
expect_failure 'plugins/hermitd/mod: tests/broken.test.ts:' 'error TS2322'
rm "$core/mod/tests/broken.test.ts"

# Keep these report-policy checks independent of CLI wording.
mkdir "$root/bin"
export PATH="$root/bin:$PATH"
cat > "$root/bin/claude" <<'STUB'
#!/usr/bin/env bash
echo "$REPORT"
STUB
chmod +x "$root/bin/claude"
export REPORT='{"manifest":{"file":"plugin.json","errors":[],"warnings":[{"path":"name","message":"unexpected warning"}]},"contents":[]}'
expect_failure 'unexpected warning'
export REPORT='{}'
expect_failure 'validator report unreadable'
export REPORT='{"manifest":{"errors":[],"warnings":[{"path":"line 1","message":"error TS2322"}]},"contents":[]}'
expect_failure 'validator report unreadable'
