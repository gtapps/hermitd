#!/usr/bin/env bun
// Install and pin the agent's own mods (Claude Code plugins with a hooks module).
//
//   mod-install <name> --bundle-stdin [--chat-command]   save, pin, install and load a mod
//   mod-install review-commit <name> --bundle-stdin      pin a reviewed mod (the headless review only)
//   mod-install pin-existing                             pin installed mods as they are and repair their install
//
// Every file of the mod travels in the Bash call (one quoted heredoc, lib/mod-bundle.ts), so
// the auto-mode classifier reads the code before it is saved. The folder lives in the agent's
// mod marketplace (`.claude/mods/`, read in place) and is installed in the scope hermitd is
// installed in, with its key after hermitd's: hermitd's core mod then judges it on every load
// and refuses it while its files are not the pinned text (mod/register.ts).

import { chatCommands, withChatCommands } from './lib/chat-commands';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { hermitDir as resolveHermitDir } from './lib/cc-compat';
import { exitError, isHelp, printJson, printUsage, readStdinIfFlagged } from './lib/cli';
import { readSettledConfig } from './lib/config-read';
import { persistConfig } from './lib/config-write';
import { enqueue } from './lib/harness-mod';
import { RESERVED_BANG_NAMES } from './lib/harness-command';
import {
  canonicalBundle, listedMods, marketplaceFile, MOD_NAME, modKey, MODS_DIR, parseBundle, readMarketplace, type BundleFile, type ModMarketplace,
} from './lib/mod-bundle';
import { writeFileAtomic } from './lib/md-write';
import { markAdopted } from './lib/mod-pins';
import {
  adoptConfiguredScripts, clearTicket, commitPin, pinState, readPins, readScript, readTicket, updatePins, writeScript, writeTicket,
} from './lib/script-pins';

type Json = any;
type Scope = 'local' | 'project';

const CLI_TIMEOUT_MS = 120_000;

export function projectRoot(dir: string): string {
  const root = path.dirname(path.resolve(dir));
  try { return fs.realpathSync(root); } catch { return root; }
}

const realpath = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

/** Runs the Claude Code CLI from `cwd`: install records are keyed to the folder they ran in. */
export function claude(args: string[], cwd: string): { ok: boolean; stdout: string; stderr: string } {
  const result = spawnSync('claude', args, { cwd, encoding: 'utf8', timeout: CLI_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] });
  return { ok: result.status === 0, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

type Listed = { id?: string; scope?: string; enabled?: boolean; projectPath?: string; readFromFolder?: string; installPath?: string };

function pluginList(root: string): Listed[] {
  const out = claude(['plugin', 'list', '--json'], root);
  if (!out.ok) throw new Error('plugin_list_failed');
  const list = JSON.parse(out.stdout);
  if (!Array.isArray(list)) throw new Error('plugin_list_failed');
  return list;
}

/** Mods go where hermitd is: local or project. A user-scope hermitd loads before any project, so local. */
export function modScope(list: Listed[], root: string): Scope {
  const hermitd = list.filter(p => p.enabled === true && typeof p.id === 'string' && p.id.startsWith('hermitd@')
    && (p.scope === 'user' || realpath(p.projectPath ?? '') === root));
  return hermitd.some(p => p.scope === 'local') ? 'local' : hermitd.some(p => p.scope === 'project') ? 'project' : 'local';
}

export const settingsFileFor = (root: string, scope: Scope) =>
  path.join(root, '.claude', scope === 'project' ? 'settings.json' : 'settings.local.json');

/**
 * Moves every key of the agent's marketplace after hermitd's in the scope's settings file,
 * so the core mod has loaded, and judges them, before they load. True when it changed.
 */
export function orderKeys(root: string, scope: Scope, marketplace: string): boolean {
  const file = settingsFileFor(root, scope);
  let settings: Json;
  try { settings = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return false; }
  const enabled = settings?.enabledPlugins;
  if (!enabled || typeof enabled !== 'object' || Array.isArray(enabled)) return false;
  const keys = Object.keys(enabled);
  const core = keys.findLastIndex(key => key.startsWith('hermitd@'));
  if (core < 0) return false;
  const mods = keys.filter(key => key.endsWith(`@${marketplace}`));
  const ordered = [...keys.filter(key => !key.endsWith(`@${marketplace}`)), ...mods];
  if (keys.every((key, i) => key === ordered[i])) return false;
  settings.enabledPlugins = Object.fromEntries(ordered.map(key => [key, enabled[key]]));
  writeFileAtomic(file, JSON.stringify(settings, null, 2) + '\n');
  return true;
}

/** Removes `id` from a scope's settings file, where a key would load the mod before hermitd judges it. */
export function dropKey(root: string, scope: Scope, id: string): boolean {
  const file = settingsFileFor(root, scope);
  let settings: Json;
  try { settings = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return false; }
  if (!settings?.enabledPlugins || !(id in settings.enabledPlugins)) return false;
  delete settings.enabledPlugins[id];
  writeFileAtomic(file, JSON.stringify(settings, null, 2) + '\n');
  return true;
}

/**
 * Agent mod keys that load before hermitd, so its core mod cannot judge them: before
 * hermitd's key in the same file, or in the project file while hermitd is in the local one.
 */
export function keysBeforeCore(root: string, marketplace: string): string[] {
  const keysOf = (scope: Scope): string[] => {
    try { return Object.keys(JSON.parse(fs.readFileSync(settingsFileFor(root, scope), 'utf8'))?.enabledPlugins ?? {}); } catch { return []; }
  };
  const local = keysOf('local');
  const project = keysOf('project');
  const isMod = (key: string) => key.endsWith(`@${marketplace}`);
  const early = (keys: string[]) => {
    const core = keys.findLastIndex(key => key.startsWith('hermitd@'));
    return core < 0 ? [] : keys.slice(0, core).filter(isMod);
  };
  const coreLocal = local.some(key => key.startsWith('hermitd@'));
  return [...new Set([...early(local), ...early(project), ...(coreLocal ? project.filter(isMod) : [])])];
}

/** The agent's marketplace, created with a name no other agent on the host shares. */
function ensureMarketplace(root: string, config: Json, name: string): ModMarketplace {
  const existing = readMarketplace(root);
  const agent = typeof config.agent_name === 'string' && config.agent_name.trim() ? config.agent_name : 'agent';
  const market: ModMarketplace = existing ?? {
    name: `${agent.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'agent'}-mods`,
    owner: { name: agent },
    plugins: [],
  };
  if (!market.plugins.some(plugin => plugin?.name === name)) {
    market.plugins = [...market.plugins, { name, source: `./${name}` }];
    fs.mkdirSync(path.dirname(marketplaceFile(root)), { recursive: true });
    writeFileAtomic(marketplaceFile(root), JSON.stringify(market, null, 2) + '\n');
  }
  return market;
}

function registerMarketplace(root: string, market: ModMarketplace): string | null {
  if (!claude(['plugin', 'marketplace', 'add', path.join(root, MODS_DIR), '--json'], root).ok) return 'marketplace_add_failed';
  if (!claude(['plugin', 'marketplace', 'update', market.name], root).ok) return 'marketplace_update_failed';
  return null;
}

/** `claude plugin validate` on a staged copy; null when it passes, else the first error. */
function validateBundle(dir: string, name: string, files: BundleFile[]): string | null {
  const staging = path.join(dir, 'state', 'mod-staging', name);
  fs.rmSync(staging, { recursive: true, force: true });
  try {
    for (const file of files) {
      fs.mkdirSync(path.dirname(path.join(staging, file.path)), { recursive: true });
      fs.writeFileSync(path.join(staging, file.path), file.content);
    }
    const out = claude(['plugin', 'validate', staging, '--json'], projectRoot(dir));
    let report: Json = null;
    try { report = JSON.parse(out.stdout); } catch { /* reported below */ }
    if (report?.success === true && out.ok) return null;
    const errors = [
      ...(report?.manifest?.errors ?? []),
      ...(Array.isArray(report?.contents) ? report.contents.flatMap((c: Json) => c?.errors ?? []) : []),
    ].map((e: Json) => String(e?.message ?? e)).filter(Boolean);
    return (errors[0] ?? 'validate_failed').replaceAll(staging + '/', '').replace(/[\r\n]+/g, ' ').slice(0, 300);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/** The install record is the one this folder and scope need; else the reason it is not. */
export function installProblem(list: Listed[], id: string, scope: Scope, root: string, folder: string): string | null {
  const record = list.find(p => p.id === id && p.scope === scope && realpath(p.projectPath ?? '') === root);
  if (!record) return 'not_installed';
  if (record.enabled !== true) return 'not_enabled';
  if (realpath(record.readFromFolder ?? '') !== realpath(folder)) return 'not_read_in_place';
  return null;
}

/** Queues `/reload-plugins` for the core mod; with no resident session the next start loads it. */
export function queueReload(dir: string): string {
  try {
    const queued = enqueue(dir, { source: 'terminal', purpose: 'mod-reload', commands: [{ command: '/reload-plugins', arg: null }] });
    return queued.status === 'queued' ? 'queued' : queued.reason;
  } catch {
    return 'queue_failed';
  }
}

function setChatCommand(dir: string, name: string): void {
  const result = persistConfig({
    hermitDir: dir, actor: 'mod-install',
    mutate: (config: Json) => {
      // An unmigrated list would read as empty and be overwritten with this one entry.
      if (Array.isArray(config?.chat_commands)) throw new Error('chat_commands_not_migrated');
      const entries = chatCommands(config);
      if (Object.hasOwn(entries, name)) return null;
      return { after: withChatCommands(config, { ...entries, [name]: {} }) };
    },
  });
  if (result.newErrors.length) throw new Error(`chat_command_rejected:${result.newErrors[0]}`);
}

async function install(dir: string, argv: string[]): Promise<void> {
  const name = argv[0];
  if (typeof name !== 'string' || !MOD_NAME.test(name)) return exitError('invalid_name');
  const chatCommand = argv.includes('--chat-command');
  if (chatCommand && RESERVED_BANG_NAMES.has(name)) return exitError('reserved_name');
  const parsed = parseBundle(await readStdinIfFlagged(argv, '--bundle-stdin'), name);
  if ('error' in parsed) return exitError(`invalid_bundle:${parsed.error}`);
  const invalid = validateBundle(dir, name, parsed.files);
  if (invalid) return exitError(`invalid_mod:${invalid}`);

  const root = projectRoot(dir);
  const config = readSettledConfig(dir);
  const key = modKey(name);
  const folder = path.join(root, key);
  const list = pluginList(root);
  const scope = modScope(list, root);

  const previousText = readScript(dir, key);
  const previousPin = readPins(dir)[key];
  const rollback = () => {
    if (previousText !== null) writeScript(dir, key, previousText);
    else fs.rmSync(folder, { recursive: true, force: true });
    updatePins(dir, pins => { if (previousPin) pins[key] = previousPin; else delete pins[key]; });
  };

  // Pinned before Claude Code sees the files: an install reloads plugins at once, and the
  // core mod refuses a mod whose files are not the pinned text.
  writeScript(dir, key, canonicalBundle(parsed.files));
  commitPin(dir, key, readScript(dir, key)!, 'mod');
  try {
    const market = ensureMarketplace(root, config, name);
    const id = `${name}@${market.name}`;
    if (installProblem(list, id, scope, root, folder)) {
      const registered = registerMarketplace(root, market);
      if (registered) { rollback(); return exitError(registered); }
      const out = claude(['plugin', 'install', id, '--scope', scope], root);
      if (!out.ok) { rollback(); return exitError(`install_failed:${(out.stderr || out.stdout).trim().split('\n').at(-1)?.slice(0, 200) ?? ''}`); }
    }
    orderKeys(root, scope, market.name);
    const problem = installProblem(pluginList(root), id, scope, root, folder);
    if (problem) { rollback(); return exitError(`install_unverified:${problem}`); }
    if (chatCommand) setChatCommand(dir, name);
    return printJson({ status: 'installed', name, id, scope, reload: queueReload(dir) });
  } catch (error) {
    rollback();
    return exitError(`mod_install_failed:${(error as Error).message}`);
  }
}

async function reviewCommit(dir: string, argv: string[]): Promise<void> {
  const name = argv[0];
  if (typeof name !== 'string' || !MOD_NAME.test(name)) return exitError('invalid_name');
  const key = modKey(name);
  const ticket = readTicket(dir, key);
  if (!ticket || ticket.path !== key) return exitError('no_review_open');
  const reject = (reason: string) => { writeTicket(dir, { ...ticket, failed: reason }); return exitError(reason); };
  const parsed = parseBundle(await readStdinIfFlagged(argv, '--bundle-stdin'), name);
  if ('error' in parsed) return reject('content_mismatch');
  const { hash } = pinState(dir, key);
  if (hash !== ticket.hash) return reject('file_changed_during_review');
  const disk = readScript(dir, key);
  if (disk === null || canonicalBundle(parsed.files) !== disk) return reject('content_mismatch');
  // The folder's own files are pinned, not the heredoc's, so the pin matches what loads.
  try { commitPin(dir, key, disk, 'mod'); } catch (error) { return reject(`save_failed:${(error as Error).message}`); }
  clearTicket(dir, key);
  return printJson({ status: 'saved', path: key, reload: queueReload(dir) });
}

/** A `.claude/mods/.claude/settings.json` that only enables agent mods: a CLI run from the wrong folder left it. */
function removeStraySettings(root: string, marketplace: string): boolean {
  const file = path.join(root, MODS_DIR, '.claude', 'settings.json');
  let stray: Json;
  try { stray = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return false; }
  const keys = Object.keys(stray ?? {});
  const enabled = Object.keys(stray?.enabledPlugins ?? {});
  if (keys.length !== 1 || keys[0] !== 'enabledPlugins' || !enabled.every(key => key.endsWith(`@${marketplace}`))) return false;
  fs.rmSync(file);
  try { fs.rmdirSync(path.dirname(file)); } catch { /* other files stay */ }
  return true;
}

/** Pins each listed mod as it is and installs it where the core mod judges it. Safe to run again. */
function pinExisting(dir: string): void {
  const root = projectRoot(dir);
  markAdopted(dir);
  const market = readMarketplace(root);
  if (!market) return printJson({ status: 'ok', pinned: [], moved: [] });
  const pinned: string[] = [];
  const moved: string[] = [];
  const failed: string[] = [];
  for (const name of listedMods(root)) {
    const key = modKey(name);
    const { state, entry } = pinState(dir, key);
    if (state !== 'missing' && !entry?.hash) { commitPin(dir, key, readScript(dir, key)!, 'mod'); pinned.push(name); }
  }
  const stray = removeStraySettings(root, market.name);
  let list = pluginList(root);
  const scope = modScope(list, root);
  for (const name of listedMods(root)) {
    const id = `${name}@${market.name}`;
    const folder = path.join(root, modKey(name));
    const records = list.filter(p => p.id === id);
    const enabledSomewhere = records.some(p => p.enabled === true) || stray;
    if (!enabledSomewhere || !installProblem(list, id, scope, root, folder)) continue;
    for (const record of records) {
      if (record.scope === scope && realpath(record.projectPath ?? '') === root) continue;
      if (record.scope === 'user') continue;
      // A record from another folder (an install run from the wrong cwd) is removed from that folder.
      const cwd = record.projectPath && fs.existsSync(record.projectPath) ? record.projectPath : root;
      claude(['plugin', 'uninstall', id, '--scope', String(record.scope)], cwd);
    }
    if (!claude(['plugin', 'install', id, '--scope', scope], root).ok) { failed.push(name); continue; }
    dropKey(root, scope === 'local' ? 'project' : 'local', id);
    moved.push(name);
  }
  if (orderKeys(root, scope, market.name)) {
    // Only mods that worked before: one the operator turned off did not fail.
    moved.push(...listedMods(root).filter(name => !moved.includes(name) && !failed.includes(name)
      && !installProblem(list, `${name}@${market.name}`, scope, root, path.join(root, modKey(name)))));
  }
  list = pluginList(root);
  for (const name of listedMods(root)) {
    if (moved.includes(name) && installProblem(list, `${name}@${market.name}`, scope, root, path.join(root, modKey(name)))) failed.push(name);
  }
  const reload = moved.length ? queueReload(dir) : undefined;
  const broken = [...new Set(failed)];
  return printJson({
    status: 'ok', pinned, moved: moved.filter(name => !failed.includes(name)),
    ...(broken.length ? {
      failed: broken,
      note: `These mods could not be reinstalled and may not work: ${broken.join(', ')}. Ask the agent to install them again.`,
    } : {}), ...(stray ? { removed_stray_settings: true } : {}), ...(reload ? { reload } : {}),
  });
}

const USAGE = [
  'mod-install <name> --bundle-stdin [--chat-command]   save, install and load a mod; its files on stdin',
  'mod-install review-commit <name> --bundle-stdin   used by the automatic review',
  'mod-install pin-existing   accept the installed mods as they are',
];

async function main(argv: string[]) {
  if (argv.some(isHelp)) return printUsage(USAGE);
  const dir = resolveHermitDir();
  const [sub, ...rest] = argv;
  if (sub !== 'pin-existing') adoptConfiguredScripts(dir, () => readSettledConfig(dir));
  if (sub === 'review-commit') return reviewCommit(dir, rest);
  if (sub === 'pin-existing') return pinExisting(dir);
  if (!sub || sub.startsWith('--')) return exitError('usage: mod-install <name> --bundle-stdin [--chat-command] | review-commit <name> --bundle-stdin | pin-existing');
  return install(dir, argv);
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch(e => exitError(`mod_install_failed:${e?.message ?? e}`));
}
