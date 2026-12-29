import { test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dir, '..');
const ALLOWED = '.hermit/bin/hermitd-run task answer .hermit';
// The whole command, so nothing can be chained before or after it.
const SHAPE = /^\.hermit\/bin\/hermitd-run task answer \.hermit(?: \[?<[\w-]+>\]?)? --chat <key> --user <sender-id> --reply (?:'?<token>'?|yes)$/;

// Auto mode suspends the `bun */scripts/task.ts*` allow rule and can deny an answer that arrived
// mid-turn; the literal hermitd-run rule still applies, and settings-gate.ts checks the sender.
test('shipped skills and prompts record a chat answer only through the allowed command', () => {
  const files = ['skills', 'agents', 'prompts'].flatMap(dir =>
    [...new Bun.Glob('**/*.md').scanSync(path.join(root, dir))].map(file => path.join(dir, file)));
  const wrong: string[] = [];
  let taught = 0;
  for (const file of files) {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    for (const [command] of text.matchAll(/[^`]*\btask(?:\.ts)?["']?\s+answer\b[^`]*--chat\b[^`]*/g)) {
      taught++;
      if (!SHAPE.test(command.trim())) wrong.push(`${file}: ${command.trim()}`);
    }
  }
  expect(wrong).toEqual([]);
  expect(taught).toBeGreaterThan(0);
  // The task skill's pinned `bun` form covers every other verb, so its rule names the exception.
  const lines = fs.readFileSync(path.join(root, 'skills/task/SKILL.md'), 'utf8').split('\n');
  expect(lines.find(line => line.includes('for every record operation'))).toContain('for every record operation except chat answers');
  expect(lines.find(line => line.startsWith('Decision replies:'))).toContain(`\`${ALLOWED}`);
});
