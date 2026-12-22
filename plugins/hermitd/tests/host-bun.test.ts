import { expect, test } from 'bun:test';
import { bunProblem } from '../scripts/lib/host-bun';

test('only recognized Bun installs can be upgraded', () => {
  const low = (file: string) => bunProblem('>=1.5.0', '1.4.5', file)!;
  for (const file of ['/home/me/.bun/bin/bun', '/Users/me/.bun/bin/bun']) {
    expect(low(file).run).toEqual([file, 'upgrade']);
    expect(low(file).text).toContain(file + ' upgrade');
  }
  for (const root of ['/opt/homebrew', '/usr/local', '/home/linuxbrew']) {
    expect(low(root + '/Cellar/bun/1.4.5/bin/bun').run).toEqual(['brew', 'upgrade', 'bun']);
  }
  for (const root of ['/usr/lib', '/home/me/.bun/install/global']) {
    const problem = low(root + '/node_modules/bun/bin/bun');
    expect(problem.run).toBeUndefined();
    expect(problem.text).toContain('npm install -g bun@latest');
  }
  for (const file of ['/mise/installs/bun/bin/bun', '/usr/bin/bun']) {
    expect(low(file).run).toBeUndefined();
    expect(low(file).text).toContain('the way it was installed');
  }
  for (const version of ['1.5.0', '1.6.0', 'unknown']) expect(bunProblem('>=1.5.0', version, '')).toBeNull();
  expect(bunProblem(undefined, '1.4.5', '')).toBeNull();
});
