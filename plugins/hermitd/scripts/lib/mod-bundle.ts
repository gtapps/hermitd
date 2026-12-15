// An agent mod's files as one text: every file under `.claude/mods/<name>/`, sorted by
// path, each after a line `=== <path> ===`. The bundle is what `mod-install` takes on
// stdin (so the auto-mode classifier reads every file in one call), what a mod pin hashes,
// and what the pin store keeps as the approved text (lib/script-pins.ts).
//
// `.claude-plugin/types/` is left out: Claude Code writes it into the folder when it loads
// the mod, so it is not the operator's code and would change the hash on every load.

import fs from 'node:fs';
import path from 'node:path';

export type BundleFile = { path: string; content: string };

export const MOD_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** The folder every agent mod lives in, relative to the project root. */
export const MODS_DIR = '.claude/mods';
const MOD_KEY = /^\.claude\/mods\/([a-z0-9][a-z0-9-]{0,63})$/;
const HEADER = /^=== (.+?)(?: ===)?$/;
const GENERATED = '.claude-plugin/types';

/** The mod name a pin key names, or null when the key is not an agent mod folder. */
export function modNameOf(key: string): string | null {
  return MOD_KEY.exec(key)?.[1] ?? null;
}

export const modKey = (name: string) => `${MODS_DIR}/${name}`;

const generated = (rel: string) => rel === GENERATED || rel.startsWith(`${GENERATED}/`);

function badPath(rel: string): boolean {
  return !rel || rel.startsWith('/') || rel.includes('\\') || rel.split('/').some(part => part === '' || part === '.' || part === '..');
}

/**
 * The files a bundle names, or an error token. Headers are `=== <path> ===`; the closing
 * marker is optional, as a reviewer sometimes drops it. A body ends at the next header.
 */
export function parseBundle(text: string, name?: string): { files: BundleFile[] } | { error: string } {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const files: BundleFile[] = [];
  let current: { path: string; lines: string[] } | null = null;
  const close = () => { if (current) files.push({ path: current.path, content: current.lines.join('\n') }); };
  for (const line of lines) {
    const header = HEADER.exec(line);
    if (header) {
      close();
      current = { path: header[1].trim(), lines: [] };
      continue;
    }
    if (!current) {
      if (line.trim()) return { error: 'text_before_first_header' };
      continue;
    }
    current.lines.push(line);
  }
  close();
  if (!files.length) return { error: 'empty_bundle' };
  const seen = new Set<string>();
  for (const file of files) {
    if (badPath(file.path)) return { error: `bad_path:${file.path}` };
    if (generated(file.path)) return { error: `generated_path:${file.path}` };
    if (seen.has(file.path)) return { error: `duplicate_path:${file.path}` };
    seen.add(file.path);
    // A body is the lines up to the next header; the newline before that header ends the file.
    file.content = file.content.replace(/\n*$/, '\n');
  }
  if (!seen.has('hooks/hooks.json')) return { error: 'missing_hooks_json' };
  const manifest = files.find(file => file.path === '.claude-plugin/plugin.json');
  if (!manifest) return { error: 'missing_plugin_json' };
  if (name !== undefined) {
    let declared: unknown;
    try { declared = JSON.parse(manifest.content)?.name; } catch { return { error: 'invalid_plugin_json' }; }
    if (declared !== name) return { error: 'name_mismatch' };
  }
  return { files: files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) };
}

/** The one text form of a set of files: sorted, each body ending in exactly one newline. */
export function canonicalBundle(files: BundleFile[]): string {
  return [...files]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map(file => `=== ${file.path} ===\n${file.content.replace(/\n*$/, '\n')}`)
    .join('');
}

/**
 * The folder's files, or null when it is missing or holds something a bundle cannot carry
 * (a symlink, a special file, a file that is not UTF-8 text, a header-shaped line), so a
 * pin check fails closed.
 */
export function readModFolder(abs: string): BundleFile[] | null {
  let stat: fs.Stats;
  try { stat = fs.lstatSync(abs); } catch { return null; }
  if (!stat.isDirectory()) return null;
  const files: BundleFile[] = [];
  const walk = (dir: string, rel: string): boolean => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (generated(childRel)) continue;
      const child = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (!walk(child, childRel)) return false; continue; }
      if (!entry.isFile()) return false;
      const bytes = fs.readFileSync(child);
      const content = bytes.toString('utf8');
      if (!Buffer.from(content, 'utf8').equals(bytes) || content.includes('\0')) return false;
      // A line shaped like a header would split the file when the bundle is read back.
      if (content.split('\n').some(line => HEADER.test(line))) return false;
      files.push({ path: childRel, content });
    }
    return true;
  };
  try { if (!walk(abs, '')) return null; } catch { return null; }
  return files.length ? files : null;
}

/** The folder as its canonical bundle, or null (see readModFolder). */
export function readModBundle(abs: string): string | null {
  const files = readModFolder(abs);
  return files ? canonicalBundle(files) : null;
}

/** Replace the folder's files with the bundle's; the engine's generated types stay. */
export function writeModFolder(abs: string, files: BundleFile[]): void {
  fs.mkdirSync(abs, { recursive: true });
  for (const entry of fs.readdirSync(abs)) {
    if (entry === '.claude-plugin') {
      for (const inner of fs.readdirSync(path.join(abs, entry))) {
        if (inner !== 'types') fs.rmSync(path.join(abs, entry, inner), { recursive: true, force: true });
      }
      continue;
    }
    fs.rmSync(path.join(abs, entry), { recursive: true, force: true });
  }
  for (const file of files) {
    const target = path.join(abs, file.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file.content);
  }
}

/** The agent's mod marketplace: a folder marketplace whose plugins Claude Code reads in place. */
export const marketplaceFile = (projectRoot: string) => path.join(projectRoot, MODS_DIR, '.claude-plugin', 'marketplace.json');

export type ModMarketplace = { name: string; owner?: unknown; plugins: { name: string; source: string; [k: string]: unknown }[]; [k: string]: unknown };

export function readMarketplace(projectRoot: string): ModMarketplace | null {
  try {
    const raw = JSON.parse(fs.readFileSync(marketplaceFile(projectRoot), 'utf8'));
    if (!raw || typeof raw !== 'object' || typeof raw.name !== 'string') return null;
    return { ...raw, plugins: Array.isArray(raw.plugins) ? raw.plugins : [] };
  } catch {
    return null;
  }
}

/** The mods the agent's marketplace lists from their own folder (`./<name>`). */
export function listedMods(projectRoot: string): string[] {
  return (readMarketplace(projectRoot)?.plugins ?? [])
    .filter(plugin => typeof plugin?.name === 'string' && MOD_NAME.test(plugin.name) && plugin.source === `./${plugin.name}`)
    .map(plugin => plugin.name);
}
