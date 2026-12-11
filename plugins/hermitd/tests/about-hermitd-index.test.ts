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
