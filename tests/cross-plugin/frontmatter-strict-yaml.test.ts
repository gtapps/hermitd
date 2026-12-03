// Cross-plugin guard: every skill and agent frontmatter is strict YAML.
//
// Claude Code's own loader is lenient (an unquoted `: ` inside a description
// still loads), but strict consumers such as other Agent Skills harnesses and
// release validators reject it. Bun.YAML is strict, so it catches the case
// before it ships.

import { test, expect } from 'bun:test';
import path from 'node:path';

import { frontmatterBlock } from '../../plugins/hermitd/tests/helpers/skill-frontmatter';

const REPO_ROOT = path.resolve(import.meta.dir, '../..');

test('skill and agent frontmatter parses as strict YAML', async () => {
  const failures: string[] = [];
  for (const pattern of ['plugins/*/skills/*/SKILL.md', 'plugins/*/agents/*.md']) {
    for await (const rel of new Bun.Glob(pattern).scan(REPO_ROOT)) {
      const text = await Bun.file(path.join(REPO_ROOT, rel)).text();
      // CRLF-tolerant; a missing block fails instead of passing unchecked.
      const block = frontmatterBlock(text);
      if (block === '') {
        failures.push(`${rel}: no frontmatter block`);
        continue;
      }
      try {
        Bun.YAML.parse(block);
      } catch (e) {
        failures.push(`${rel}: ${(e as Error).message}`);
      }
    }
  }
  expect(failures).toEqual([]);
});
