import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { isContainer } from '../scripts/lib/container';
import { PLUGIN_ROOT } from './helpers/run';
import { withDir } from './helpers/workdir';

describe('static file checks', () => {
  test('hermitd-exec reports version skew, not corruption, on a missing script', () => {
    const src = fs.readFileSync(path.join(PLUGIN_ROOT, 'scripts', 'hermitd-exec.sh'), 'utf8');
    expect(src).not.toContain('may be corrupted');
    expect(src).toContain('may predate this command');
    expect(src).toContain('hermitd update');
  });
});

test("only a host start and watchdog run without the project's .env and bunfig.toml", withDir(async root => {
  fs.writeFileSync(path.join(root, 'bun'), '#!/bin/sh\necho "$@"\n', { mode: 0o755 });
  const run = (name: string, env = {}) => Bun.spawnSync(['bash', path.join(PLUGIN_ROOT, 'scripts/hermitd-exec.sh'), name, 'arg'], { env: { PATH: `${root}:/usr/bin:/bin`, ...env } }).stdout.toString();
  for (const name of ['hermitd-start', 'hermitd-watchdog']) {
    if (!isContainer()) expect(run(name)).toMatch(new RegExp(`^--config=/dev/null --no-env-file \\S+/${name}\\.ts arg\\n$`));
    expect(run(name, { container: 'docker' })).toMatch(new RegExp(`^\\S+/${name}\\.ts arg\\n$`));
  }
  expect(run('hermitd-stop')).toMatch(/^\S+\/hermitd-stop\.ts arg\n$/);
}));
