// Extension contract test.
//
// docs/extension-contract.md lists the names builders may rely on across
// releases. This test reads those lists and fails when a listed name disappears
// from the plugin, so a removal or rename becomes a deliberate doc change
// shipped under the page's deprecation rules.
//
// Usage: bun run test hermitd -- tests/extension-contract.test.ts   (from the repo root)

import { afterAll, describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { PLUGIN_ROOT, runScript } from './helpers/run';
import { freshDirFactory } from './helpers/workdir';
import { SETTLED_KEYS } from '../scripts/lib/config-read';
import { PROFILE_LEVELS } from '../scripts/hermitd-start';
import { BUILTIN_DOCTOR, BUILTIN_DREAM, BUILTIN_LATER, BUILTIN_REFLECT } from '../scripts/lib/routines/gate';

const read = (rel: string) => fs.readFileSync(path.join(PLUGIN_ROOT, rel), 'utf-8');
const exists = (rel: string) => fs.existsSync(path.join(PLUGIN_ROOT, rel));

const page = read('docs/extension-contract.md');
const surface = page.slice(page.indexOf('\n## Public surface'), page.indexOf('\n## Turning features off'));

/** Backticked names from the bullets under one `### <heading>` of the public surface. */
function listed(heading: string): string[] {
  const start = surface.indexOf(`\n### ${heading}\n`);
  if (start < 0) return [];
  const end = surface.indexOf('\n### ', start + 1);
  const body = surface.slice(start, end < 0 ? undefined : end);
  return [...body.matchAll(/^- (?:builtin )?`([^`]+)`/gm)].map(m => m[1]);
}

function contract(heading: string, check: (name: string) => boolean): void {
  describe(heading, () => {
    const names = listed(heading);
    test('lists at least one name', () => expect(names.length).toBeGreaterThan(0));
    for (const name of names) test(name, () => expect(check(name)).toBe(true));
  });
}

contract('Skills', name => exists(`skills/${name}/SKILL.md`));

contract('hermitd-run verbs', name => exists(`scripts/${name}.ts`) || exists(`scripts/${name}.sh`));

describe('hermitd-run verbs answer --help and write nothing', () => {
  const { freshDir, cleanup } = freshDirFactory('contract-help-');
  afterAll(cleanup);
  for (const name of listed('hermitd-run verbs')) test(name, async () => {
    const root = freshDir();
    fs.mkdirSync(path.join(root, '.hermit/state'), { recursive: true });
    fs.writeFileSync(path.join(root, '.hermit/config.json'), '{}\n');
    const files = () => fs.readdirSync(root, { recursive: true }).map(String).sort();
    const before = files();
    for (const flag of ['--help', '-h']) {
      const result = await runScript(`${name}.ts`, { args: [flag], cwd: root, env: { AGENT_DIR: path.join(root, '.hermit') } });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toStartWith('Usage:');
    }
    expect(files()).toEqual(before);
    expect(fs.readFileSync(path.join(root, '.hermit/config.json'), 'utf8')).toBe('{}\n');
  });
});

const noticeSource = read('scripts/channel-send.ts');
contract('Notice audiences', name => noticeSource.includes(`'${name}'`));

contract('Helper launch settings (read only)', name =>
  name === '.hermit/state/helper-settings.json' &&
  read('scripts/hermitd-start.ts').includes("writeFileAtomic(path.resolve(STATE_DIR, 'helper-settings.json')"));

contract('Hook profiles', name => name in PROFILE_LEVELS);

// Builtin names come from their registry; the verdict words have none, so the gate's parser source stands in.
const builtins: string[] = [BUILTIN_REFLECT, BUILTIN_DOCTOR, BUILTIN_LATER, BUILTIN_DREAM];
const gate = read('scripts/lib/routines/gate.ts');
contract('Routine precheck', name =>
  /^[A-Z]+$/.test(name) ? gate.includes(`'${name}'`) || gate.includes(`^${name}`) : builtins.includes(name));

const checks = read('scripts/lib/doctor-custom-checks.ts');
contract('Doctor check script', name => checks.includes(name));

const watch = read('scripts/watch-monitor.ts') + read('scripts/validate-config.ts');
contract('Watch entries', name => watch.includes(name));

const tasks = read('scripts/lib/tasks.ts');
contract('Task record frontmatter (read only)', name => new RegExp(`\\b${name}\\b`).test(tasks));

describe('Config keys', () => {
  const reference = read('docs/config-reference.md');
  const table = reference.slice(reference.indexOf('## Top-Level Keys'), reference.indexOf('\n---', reference.indexOf('## Top-Level Keys')));
  const keys = [...table.matchAll(/^\| `([a-z_]+)` \|/gm)].map(m => m[1]);
  test('the page points at the reference', () => expect(surface).toContain('config-reference.md#top-level-keys'));
  test('the reference lists top-level keys', () => expect(keys.length).toBeGreaterThan(0));
  for (const key of keys) test(key, () => expect(SETTLED_KEYS).toContain(key));
});
