// Which commands a `Bash(...)` rule covers.
import { describe, expect, test } from 'bun:test';
import { commandsIn, isBashRule, rulesFor } from '../scripts/lib/bash-rules';

const RULES = ['Bash(docker *)', 'Bash(git push --force*)', 'Bash(*--no-verify*)'];
const covered = (line: string, rules = RULES) => rulesFor(line, rules);

describe('the spellings Claude Code itself was seen to match (2.1.358)', () => {
  const matched = ['docker ps', 'docker', 'cd /tmp && docker ps', 'echo $(docker ps)', 'echo `docker ps`', '(docker ps)', 'if true; then docker ps; fi',
    'FOO=1 docker ps', 'timeout 5 docker ps', 'env docker ps', '/usr/bin/docker ps', 'echo ps | xargs docker', 'echo ps | xargs -n1 docker', 'docker  ps',
    '"docker" ps', '\\docker ps', 'nohup docker ps', 'sleep 0 & docker ps', 'exec docker ps', 'git push --force origin fix',
    'git push --force-with-lease origin fix', 'git log -1 --grep="--no-verify"'];
  for (const line of matched) test(line, () => expect(covered(line)).toHaveLength(1));
  for (const line of ['echo "docker ps"', "bash -c 'docker ps'", 'eval "docker ps"', "ssh host 'docker ps'", 'docker-compose ps', 'bash run.sh', 'true # docker ps']) {
    test(`not ${line}`, () => expect(covered(line)).toEqual([]));
  }
});

test('one force push right covers the flag wherever git takes it', () => {
  for (const line of ['git push -f', 'git push -f origin main', 'git push origin fix --force', 'git push origin fix -f', 'git -C ../app push --force origin fix',
    'git -c core.x=1 push origin fix --force-with-lease=fix:abc', 'cd app && git fetch && git push --force-with-lease']) {
    expect([line, covered(line)]).toEqual([line, ['Bash(git push --force*)']]);
  }
  for (const line of ['git push', 'git push origin fix', 'git push --follow-tags', 'git push origin my-fix', 'git commit -m "push --force later"']) expect([line, covered(line)]).toEqual([line, []]);
});

test('the right to add tools covers taking them away, and not looking at them', () => {
  const rules = ['Bash(claude mcp add*)', 'Bash(claude plugin install*)'];
  for (const line of ['claude mcp add crm https://x.test/mcp', "claude mcp add-json crm '{}'", 'claude mcp remove crm']) expect([line, covered(line, rules)]).toEqual([line, [rules[0]]]);
  for (const line of ['claude plugin install a@b --scope local', 'claude plugin i a@b', 'claude plugins install a@b', 'claude plugin uninstall a@b', 'claude plugin remove a@b', 'claude plugin enable a@b',
    'claude plugin disable a@b', 'claude plugin marketplace add org/repo', 'claude plugins marketplace rm lab']) expect([line, covered(line, rules)]).toEqual([line, [rules[1]]]);
  for (const line of ['claude mcp list', 'claude mcp get crm', 'claude plugin list', 'claude plugin init x', 'claude plugin update a@b', 'claude plugin marketplace update lab']) expect([line, covered(line, rules)]).toEqual([line, []]);
});

test('sudo does not hide a command', () => {
  for (const line of ['sudo docker ps', 'sudo -n docker ps', 'sudo -u deploy docker ps']) expect(covered(line)).toEqual(['Bash(docker *)']);
});

test('a heredoc is text, on its own and in a quoted substitution', () => {
  for (const line of [
    "cat > notes.md <<'EOF'\ndocker ps\nuse --no-verify\nEOF",
    'git commit -m "$(cat <<\'EOF\'\nExplain (why) it\'s not --no-verify :)\n\ndocker ps\nEOF\n)"',
  ]) expect(covered(line)).toEqual([]);
  expect(covered("cat <<'EOF' > a\ntext\nEOF\ndocker ps")).toEqual(['Bash(docker *)']);
  expect(covered("cat <<'EOF' > a && docker ps\ntext\nEOF")).toEqual(['Bash(docker *)']);
});

test('text around a command does not change what it is', () => {
  expect(commandsIn("A='x y' B=1 dock=1 terraform apply; do_it")).toEqual(['terraform apply', 'do_it']);
  expect(commandsIn('echo "a; docker ps" $(echo ")" ; ls)')).toEqual(['echo ")"', 'ls', 'echo "a; docker ps" $(echo ")" ; ls)']);
  expect(commandsIn("docker ps -q | while read x; do docker rm $x; done")).toEqual(['docker ps -q', 'read x', 'docker rm $x', 'done']);
});

test('a pattern of `case` and a sum are no commands, and what they lead to still is', () => {
  for (const line of ['case "$1" in\n  docker) echo d ;;\n  ssh) echo s ;;\nesac', 'case $x in a|docker) echo;; esac', 'echo $((docker + 1))']) expect(covered(line)).toEqual([]);
  for (const line of ['case $x in up) docker ps ;; esac', 'echo $(( $(docker ps | wc -l) + 1 ))', '(cd a && (ls)); docker ps', 'f() { docker ps; }']) {
    expect(covered(line)).toEqual(['Bash(docker *)']);
  }
});

test('every matching rule counts, a lab\'s own included', () => {
  expect(covered('git push --force origin main', ['Bash(git push *)', 'Bash(git push --force*)', 'Bash(terraform *)'])).toEqual(['Bash(git push *)', 'Bash(git push --force*)']);
  expect(covered('terraform apply', ['Bash(terraform:*)', 'Bash(terraform apply)', 'Bash(terraform apply *)', 'Bash(terra)'])).toEqual(['Bash(terraform:*)', 'Bash(terraform apply)', 'Bash(terraform apply *)']);
  expect(covered('kubectl.exe get', ['Bash(kubectl *)', 'Bash(kubectl.exe *)'])).toEqual(['Bash(kubectl.exe *)']);
});

test('a rule needs a pattern', () => {
  expect(['Bash(docker *)', 'Bash(*)', 'Bash(a|b *)'].map(isBashRule)).toEqual([true, true, true]);
  expect(['Bash', 'Bash()', 'Bash( )', 'Edit(x)', 'bash(x)', 'Bash(a\nb)'].map(isBashRule)).toEqual([false, false, false, false, false, false]);
});
