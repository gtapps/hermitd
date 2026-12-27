// hatch-options.json contract test. (bun test port of test-hatch-options-contract.sh)
//
// Asserts:
// 1. state-templates/GITIGNORE-APPEND.txt contains the new local-file entries.
// 2. Skills that still open hatch-options.json themselves reference the same
//    canonical path AND the "target" field name — catching a path typo or a
//    field rename in one reader but not the others.
// 3. Skills that delegate to scripts/domain-hatch.ts route through it and do
//    NOT carry a second copy of the precedence rules or the stamp schema.
//
// Domain-plugin hatches are covered by tests/cross-plugin/, not here: that
// suite discovers them from the filesystem instead of a hardcoded list, which
// is how hermitd-feed went untested in the sibling checks this file used to do.
//
// Scope: monorepo-internal. Reads OUR shipping files only.
//
// Usage: bun run test hermitd -- tests/hatch-options-contract.test.ts   (from the repo root)

import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { PLUGIN_ROOT } from './helpers/run';
import { PROTECTED_FILES } from '../scripts/settings-gate';

const CANONICAL_PATH = '.hermit/state/hatch-options.json';
const TARGET_KEY = '"target"';

describe('GITIGNORE-APPEND.txt', () => {
  const gitignorePath = path.join(PLUGIN_ROOT, 'state-templates', 'GITIGNORE-APPEND.txt');

  test('GITIGNORE-APPEND.txt exists', () => {
    expect(fs.existsSync(gitignorePath)).toBe(true);
  });

  const lines = fs.readFileSync(gitignorePath, 'utf-8').split('\n');

  test('GITIGNORE-APPEND.txt lists CLAUDE.local.md', () => {
    expect(lines).toContain('CLAUDE.local.md');
  });

  test('GITIGNORE-APPEND.txt lists .claude/settings.local.json', () => {
    expect(lines).toContain('.claude/settings.local.json');
  });

  test('GITIGNORE-APPEND.txt lists .hermit/tasks/', () => {
    expect(lines).toContain('.hermit/tasks/');
  });

  // Derived from the settings gate's own list, so a new protected file is a decision here:
  // it is ignored, or it is one of the agent's own files, which its repository keeps.
  // A directory line ending in `/` covers protected paths under it.
  test('only the agent\'s own settings and prompts are both protected and committed', () => {
    const committed = PROTECTED_FILES.map(name => `.hermit/${name}`).filter(target =>
      !lines.some(line => line === target || (line.endsWith('/') && target.startsWith(line))));
    expect(committed.sort()).toEqual(['.hermit/config.json', '.hermit/helper-prompt.md', '.hermit/resident-prompt.md']);
  });
});

// Plain readers: these skills still open the file themselves, so they must keep
// naming the canonical path and the field.
const DIRECT_READERS = [
  'skills/docker-setup/deploy.md',
];

for (const rel of DIRECT_READERS) {
  describe(rel, () => {
    const file = path.join(PLUGIN_ROOT, rel);

    test(`${rel} exists`, () => {
      expect(fs.existsSync(file)).toBe(true);
    });

    const content = fs.readFileSync(file, 'utf-8');

    test(`${rel} references ${CANONICAL_PATH}`, () => {
      expect(content).toContain(CANONICAL_PATH);
    });

    test(`${rel} references ${TARGET_KEY} field`, () => {
      expect(content).toContain(TARGET_KEY);
    });
  });
}

// Delegating consumers: hatch and hermit-evolve no longer resolve or stamp the
// target themselves — scripts/domain-hatch.ts owns it, so both must route
// through it and neither may carry a second copy of the rules. A skill that
// re-inlines the precedence prose here is the drift this test exists to catch.
const DELEGATORS: Array<{ rel: string; verb: string }> = [
  { rel: 'skills/hatch/SKILL.md', verb: 'ensure-target' },
  // hermit-evolve's hatch-options read lives in reference.md (step 1), read only
  // by the evolve-runner subagent — SKILL.md is a thin routing stub.
  { rel: 'skills/hermit-evolve/reference.md', verb: 'preflight' },
];

for (const { rel, verb } of DELEGATORS) {
  describe(rel, () => {
    const file = path.join(PLUGIN_ROOT, rel);

    test(`${rel} exists`, () => {
      expect(fs.existsSync(file)).toBe(true);
    });

    const content = fs.readFileSync(file, 'utf-8');

    test(`${rel} invokes domain-hatch.ts ${verb}`, () => {
      if (rel.endsWith('/reference.md')) {
        expect(content).toContain('`domain-hatch-preflight` (Commands)');
        expect(content).toContain('`domain-hatch-ensure-target` (Commands)');
        expect(fs.readFileSync(path.join(PLUGIN_ROOT, 'agents/evolve-runner.md'), 'utf8')).toContain('domain-hatch.ts preflight');
      } else {
        expect(content).toContain('domain-hatch.ts');
      }
      expect(content).toContain(verb);
    });

    test(`${rel} does not restate the scope-precedence rules`, () => {
      expect(content).not.toMatch(/precedence[\s\S]{0,80}`?local`?[\s\S]{0,40}`?project`?[\s\S]{0,40}`?user`?/);
    });

    test(`${rel} does not restate the five-field stamp schema`, () => {
      expect(content).not.toMatch(/"stamped_by":\s*"/);
    });
  });
}
