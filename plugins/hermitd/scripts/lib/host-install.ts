import { spawnSync } from 'node:child_process';
import { resolvePlugin, isResolveError } from './domain-hatch/resolve';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registryDir, registerInMarketplace } from './host-registry';
import { writeFileAtomic } from './md-write';
import { appliesTo, SCOPE_RANK } from './plugin-install';

export function hostPlugins(project: string): any[] {
  const result = spawnSync('claude', ['plugin', 'list', '--json'], { cwd: project, encoding: 'utf8', timeout: 10000 });
  if (result.error || result.status !== 0) throw new Error('Could not read claude plugin list --json');
  const list = JSON.parse(result.stdout);
  if (!Array.isArray(list)) throw new Error('Invalid claude plugin list --json');
  return list;
}

export function hostInstall(project: string, list = hostPlugins(project)) {
  const resolved = resolvePlugin(list, 'hermitd', project);
  if (isResolveError(resolved)) throw new Error(resolved.message);
  const entry = list.filter(p => p.enabled === true && p.id?.startsWith('hermitd@') && p.installPath === resolved.installPath
    && appliesTo(p, project)).sort((a, b) => SCOPE_RANK[a.scope] - SCOPE_RANK[b.scope])[0];
  if (!entry) throw new Error('Core installation binding is unavailable');
  return { id: entry.id as string, scope: entry.scope as string, projectPath: entry.projectPath as string | undefined, installPath: resolved.installPath };
}
export type Host = ReturnType<typeof hostInstall>;

export function hostRemedy(host: Host): string {
  // Third-party catalogs are cached: without a refresh, both commands resolve to the old version.
  return `claude plugin marketplace update ${host.id.split('@')[1]} && ` + (host.scope === 'user'
    ? `claude plugin install ${host.id} --scope local` : `claude plugin update ${host.id} --scope ${host.scope}`);
}

const BIN = '.hermit/bin';
/** True when a command of `.hermit/bin/` is gone, as in a clone: Git never carries that folder. */
export const binMissing = (project: string, name: string): boolean => !fs.existsSync(path.join(project, BIN, name));

/** Put missing commands back in `.hermit/bin/` from this agent's own installed core. What is there stays. */
export function restoreBin(project: string, host: Host): void {
  const bin = path.join(project, BIN);
  fs.mkdirSync(bin, { recursive: true });
  // A link could lead a write out of the agent's folder.
  if (fs.realpathSync(bin) !== path.join(fs.realpathSync(project), BIN)) return;
  const source = path.join(host.installPath, 'state-templates/bin');
  for (const name of fs.readdirSync(source)) {
    const target = path.join(bin, name);
    if (fs.lstatSync(target, { throwIfNoEntry: false })) continue;
    writeFileAtomic(target, fs.readFileSync(path.join(source, name), 'utf8'), 0o755, { enforceMode: true });
  }
}

export const HOST_MARKER = '# hermitd: managed host CLI';
interface Binding { id: string; scope: string; projectPath?: string }
const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
// Returns the `hermitd-cli install` result: a skip status when the target is not ours, else null.
export function installHost(project: string, root: string, binding: Binding): { status: 'skip'; reason: 'foreign_target'; path: string } | null {
  const target = path.join(os.homedir(), '.local/bin/hermitd');
  let existing: string | null = null;
  try {
    const stat = fs.lstatSync(target);
    const foreign = { status: 'skip', reason: 'foreign_target', path: target } as const;
    if (stat.isSymbolicLink() || !stat.isFile()) return foreign;
    existing = fs.readFileSync(target, 'utf8');
    if (!existing.split('\n').includes(HOST_MARKER)) return foreign;
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const mp = binding.id.slice('hermitd@'.length);
  const dir = registryDir(mp);
  const bindingFile = path.join(dir, 'binding.json');
  const template = fs.readFileSync(path.join(root, 'state-templates/host/hermitd'), 'utf8');
  // Function replacers: a string replacement would expand `$'`/`$&` inside the quoted path.
  const content = template.replace('__HERMIT_BINDING__', () => quote(bindingFile)).replace('__HERMIT_UPDATE_ID__', () => quote(binding.id));
  const paths = (process.env.PATH ?? '').split(path.delimiter).map(p => path.resolve(p || '.'));
  const earlier = paths.map(p => path.join(p, 'hermitd')).find(p => {
    try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile(); } catch { return false; }
  });
  if (earlier && earlier !== target) console.error(`[hermit] ${earlier} is earlier on PATH; use ${target} or adjust PATH.`);
  if (!paths.includes(path.dirname(target))) console.error(`[hermit] Add ${path.dirname(target)} to PATH.`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (existing !== content) fs.writeFileSync(target, content, { mode: 0o755 });
  fs.chmodSync(target, 0o755);
  fs.mkdirSync(dir, { recursive: true });
  writeFileAtomic(bindingFile, JSON.stringify(binding) + '\n');
  // Use the bound marketplace even when invoked from the catalog clone.
  registerInMarketplace(mp, project, fs.existsSync(path.join(project, 'docker-compose.hermit.yml')) ? 'docker' : 'tmux');
  return null;
}
