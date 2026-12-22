import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { cmpSemver } from './semver';

export interface BunProblem { minimum: string; text: string; run?: string[] }

export function bunProblem(declared: unknown, version: string, realPath: string): BunProblem | null {
  const minimum = typeof declared === 'string' ? declared.replace(/^[>=\s]+/, '').trim() : '';
  if (cmpSemver(version, minimum) >= 0) return null;
  const why = `Bun ${version} is below hermitd's minimum ${minimum} (${realPath}).`;
  if (realPath.includes('/node_modules/')) return { minimum, text: why + ' Run `npm install -g bun@latest`.' };
  const run = realPath.includes('/Cellar/bun/') ? ['brew', 'upgrade', 'bun']
    : realPath.endsWith('/.bun/bin/bun') ? [realPath, 'upgrade'] : undefined;
  if (!run) return { minimum, text: why + ' Upgrade it the way it was installed.' };
  return { minimum, text: why + ' Run `' + run.map(arg => Bun.$.escape(arg)).join(' ') + '`.', run };
}

export function pathBun() {
  const file = Bun.which('bun');
  if (!file) return null;
  try {
    const realPath = fs.realpathSync(file);
    const version = execFileSync(file, ['--version'], { cwd: '/', encoding: 'utf8', timeout: 5000 }).trim();
    return { realPath, version };
  } catch { return null; }
}
