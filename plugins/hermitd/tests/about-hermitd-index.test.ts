// The about-hermitd skill routes questions through its index of docs pages. A page
// missing from the index is one the agent is never pointed at, and an indexed page
// that no longer exists sends it to a dead path.
//
// Usage: bun run test hermitd -- tests/about-hermitd-index.test.ts   (from the repo root)

import { test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { PLUGIN_ROOT } from './helpers/run';

const skill = fs.readFileSync(path.join(PLUGIN_ROOT, 'skills', 'about-hermitd', 'SKILL.md'), 'utf-8');
// Pages are named in the first column of the index table; the second column describes them.
const firstColumn = skill.slice(skill.indexOf('## Index')).split('\n').map(row => row.split('|')[1] ?? '').join('\n');
const indexed = [...firstColumn.matchAll(/`([a-z0-9-]+\.md)`/g)].map(m => m[1]).sort();
const pages = fs.readdirSync(path.join(PLUGIN_ROOT, 'docs')).filter(f => f.endsWith('.md')).sort();

test('the index lists every docs page and nothing else', () => {
  expect(indexed).toEqual(pages);
});

test('customization has its own route apart from repository internals', () => {
  const builder = skill.split('\n').find(row => row.startsWith('| `build-your-agent.md`'));
  expect(builder).toContain('INSTRUCTIONS.md');
  expect(builder).toMatch(/skills/i);
  expect(builder).not.toContain('architecture.md');
});

test('release history and current project questions route to installed sources', () => {
  const lookup = skill.slice(0, skill.indexOf('## Index'));
  expect(lookup).toContain('${CLAUDE_PLUGIN_ROOT}/docs/');
  expect(lookup).toContain('${CLAUDE_PLUGIN_ROOT}/CHANGELOG.md');
  for (const owner of ['hermit-settings', 'hermit-routines', 'hermit-doctor', 'watch']) {
    expect(lookup).toContain(`/hermitd:${owner}`);
    expect(fs.existsSync(path.join(PLUGIN_ROOT, 'skills', owner, 'SKILL.md'))).toBe(true);
  }
});
