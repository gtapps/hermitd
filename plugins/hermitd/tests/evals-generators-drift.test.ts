// Drift guard for generated eval cases: every evals/_generators/gen-*.ts runs
// against a temporary copy of this plugin, and the copy's evals/ must match the
// checkout byte for byte. A failure means a script, stub or generator changed
// without regenerating: run the named generator from the plugin root
// (`bun evals/_generators/<gen>.ts`) and commit its output in the same change.
//
// Usage: bun run test hermitd -- tests/evals-generators-drift.test.ts   (from the repo root)

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { EVALS, PLUGIN } from '../evals/_generators/lib';
import { walkFiles } from './helpers/run';

const GENERATORS = fs.readdirSync(path.join(EVALS, '_generators')).filter(name => /^gen-.+\.ts$/.test(name)).sort();
/** Ignored or bulky trees no generator writes or reads. */
const SKIP = new Set(['node_modules', 'graphify-out', 'results']);

let copy = '';
/** Suite folder under evals/ -> the generators that reported it. */
const suites = new Map<string, string[]>();

beforeAll(() => {
  copy = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-evals-drift-'));
  fs.cpSync(PLUGIN, copy, { recursive: true, filter: src => !SKIP.has(path.basename(src)) });
});

afterAll(() => {
  if (copy) fs.rmSync(copy, { recursive: true, force: true });
});

describe('generated eval cases match their generators', () => {
  test.each(GENERATORS)('%s runs', gen => {
    const r = Bun.spawnSync([process.execPath, path.join('evals', '_generators', gen)], { cwd: copy });
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    const { suite } = JSON.parse(r.stdout.toString().trim().split('\n').at(-1)!) as { suite: string };
    suites.set(suite, [...(suites.get(suite) ?? []), gen]);
  }, 120_000); // A generator spawns real plugin scripts per case; gen-initiative takes about 10 s alone and passed 45 s under full-suite load.

  test('every generated file is committed as generated', () => {
    const stale = walkFiles(path.join(copy, 'evals'), () => true, SKIP)
      .map(file => path.relative(copy, file))
      .filter(rel => {
        const committed = path.join(PLUGIN, rel);
        return !fs.existsSync(committed) || !fs.readFileSync(committed).equals(fs.readFileSync(path.join(copy, rel)));
      })
      .sort()
      .map(rel => `${rel} (run ${(suites.get(rel.split(path.sep)[1]) ?? ['its generator']).join(' or ')})`);
    expect(stale).toEqual([]);
  });
});
