// One file with a whole agent in it, for a move or a lost machine: `hermitd backup create`,
// `hermitd backup verify` and `hermitd restore`. Guide: docs/backup.md, "One file with everything".
//
// The file is a .tar.gz of `manifest.json` and `agent/`. It holds only files and folders: links are
// in the manifest, so nothing can be written through one while it is unpacked. Nothing in a file is
// ever run, and Git is never run on one.
//
// `collect` is internal. It writes the archive to stdout where the agent's memory can be seen: in
// the container for a Docker agent, else in a child process on the host.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hasMemory, isWithin } from './lib/cc-compat';
import { printJson, readJson } from './lib/cli';
import { isContainer } from './lib/container';
import { dockerFolder, runningAgents } from './lib/docker-folder';
import { isDockerProject } from './lib/host-registry';
import { writeFileAtomic } from './lib/md-write';
import { isPaused } from './lib/pause';
import { readRuntimeState, sessionConfigDir } from './lib/runtime';
import { defaultConfigDir } from './lib/setup-token';
import { MIN_FREE_FOR_OWN, NEVER_LINKS, collectAgent, privateDir, type CollectedMemory, type LeftOut } from './lib/snapshot';
import { UPDATE_PROMPT_TIMEOUT_MS, askTerminal, askWithTimeout } from './lib/terminal-prompt';
import { utcISOStamp } from './lib/time';

const FORMAT = 1;
const WORK_PREFIX = '.hermitd-backup-';
// What marks such a folder as ours, whatever its name: nothing else is ever removed.
const WORK_MARK = '.hermitd-work-folder';
const SHIPPED_BIN = path.join(import.meta.dir, '../state-templates/bin');
const DAY_MS = 24 * 60 * 60 * 1000;
const INSTALLER = 'curl -fsSL https://gtapps.github.io/hermitd/install.sh | bash -s --';
const LOCAL_SETTINGS = '.claude/settings.local.json';
const MAIN_SETTINGS = '.hermit/claude-settings.json';
const MIRROR = '.hermit/memory-mirror/memory';
/** What belongs to the old machine or its running session. Pause files stay. */
const STALE_STATE = /\.lock$|^runtime\.json$|^\.heartbeat$|-liveness\.json$|^backup-(?:status|schedule)\.json$/;

interface Manifest {
  format: number; created_at: string; plugin_version: string; name: string; folder: string; folder_mode: number; docker: boolean;
  memory: CollectedMemory; git: boolean; vanished: number; maybe_in_use: string[]; left_out: LeftOut[];
  folders: { path: string; mode: number }[];
  files: { path: string; mode: number; size: number; sha256: string }[];
  links: { path: string; target: string }[];
}
/** One thing to do next. `person`: a coding assistant cannot do it. */
interface Step { text: string; run?: string; person?: true }

/** A stop with its reason, and the exact next thing to do. */
class Refusal extends Error {
  constructor(readonly token: string, message: string, readonly next: string) { super(message); }
}

const quote = (text: string) => /^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`;
// Names come from the agent's folder or a stranger's file, and go to a terminal.
const plain = (text: string) => text.replace(/[\x00-\x1f\x7f-\x9f]/g, '?');
const byteText = (n: number) => n < 1e6 ? `${Math.ceil(n / 1e3)} kB` : n < 1e9 ? `${(n / 1e6).toFixed(1)} MB` : `${(n / 1e9).toFixed(2)} GB`;

/** A private folder in `parent`. One that a stopped run left there goes after a day. */
function workFolder(parent: string): string {
  for (const name of fs.readdirSync(parent)) {
    const old = path.join(parent, name);
    if (!name.startsWith(WORK_PREFIX)) continue;
    const stat = fs.lstatSync(old, { throwIfNoEntry: false });
    if (stat?.isDirectory() && fs.existsSync(path.join(old, WORK_MARK)) && stat.uid === process.getuid?.() && Date.now() - stat.mtimeMs > DAY_MS) fs.rmSync(old, { recursive: true, force: true });
  }
  const work = fs.mkdtempSync(path.join(parent, WORK_PREFIX));
  fs.writeFileSync(path.join(work, WORK_MARK), '');
  return work;
}

// One for all files: an agent can have many small ones.
const chunk = Buffer.allocUnsafe(1024 * 1024);
function digest(file: string): { size: number; sha256: string; sqlite: boolean } {
  const hash = new Bun.CryptoHasher('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    let size = 0;
    let sqlite = false;
    for (let n; (n = fs.readSync(fd, chunk)) > 0; size += n) {
      if (size === 0) sqlite = chunk.subarray(0, n).toString('latin1', 0, 16) === 'SQLite format 3\0';
      hash.update(chunk.subarray(0, n));
    }
    return { size, sha256: hash.digest('hex'), sqlite };
  } finally { fs.closeSync(fd); }
}

/** Names that are not ASCII need a UTF-8 locale in the tar of macOS, which would also add its own files. */
const tarEnv = () => ({ ...process.env, LC_ALL: process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8', COPYFILE_DISABLE: '1' });

/** A settings file of the agent in `folder`, or {} when it has none. */
function settingsIn(folder: string, rel: string): Record<string, unknown> {
  const file = path.join(folder, rel);
  if (!fs.existsSync(file)) return {};
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch { /* said below */ }
  throw new Refusal('invalid_settings', `${rel} is not valid JSON, so the memory folder cannot be set in it.`,
    `Repair ${rel} in the agent's folder and make the file again. If the agent is gone, unpack the file by hand with \`tar -xzf\` in an empty private folder.`);
}

// ---------------------------------------------------------------------------
// Collect
// ---------------------------------------------------------------------------

function collect(project: string): void {
  const root = fs.realpathSync(project);
  const configDir = defaultConfigDir();
  const parent = privateDir(configDir, root);
  const work = workFolder(parent);
  try {
    const agent = path.join(work, 'agent');
    fs.mkdirSync(agent, { mode: 0o700 });
    let got: ReturnType<typeof collectAgent>;
    try { got = collectAgent(root, configDir, agent); }
    catch (error: any) {
      if (error.message === 'low_disk') throw new Refusal('low_disk', `The disk with ${parent} has too little space for a copy.`, 'Free some space on it and run the same command again.');
      throw new Refusal('unreadable', `Could not copy everything: ${plain(error.message)}`, 'Make those files readable for the agent\'s user, or move them out of the folder, and run the same command again.');
    }
    settingsIn(agent, LOCAL_SETTINGS);
    settingsIn(agent, MAIN_SETTINGS);
    if (got.git) {
      const sound = (dir: string) => spawnSync('git', ['--git-dir', path.join(dir, '.git'), 'fsck', '--connectivity-only'], { cwd: '/', stdio: 'ignore' }).status === 0;
      // A repository that was damaged before is still worth having.
      if (!sound(agent) && sound(root)) {
        throw new Refusal('changed_while_copying', 'The agent saved to Git while it was being copied.', 'Run the same command again.');
      }
    }
    const maybe_in_use: string[] = [];
    const files = got.files.map(({ path: rel, mode }) => {
      const { size, sha256, sqlite } = digest(path.join(agent, rel));
      if (sqlite && !rel.startsWith('.git/') && rel !== '.hermit/state/channel-log.sqlite') maybe_in_use.push(rel);
      return { path: rel, mode, size, sha256 };
    });
    const manifest: Manifest = {
      format: FORMAT, created_at: utcISOStamp(new Date()),
      plugin_version: readJson(path.join(import.meta.dir, '../.claude-plugin/plugin.json'))?.version ?? 'unknown',
      name: path.basename(root), folder: project, folder_mode: fs.statSync(root).mode & 0o777, docker: isContainer(),
      memory: got.memory, git: got.git, vanished: got.vanished, maybe_in_use, left_out: got.leftOut,
      folders: got.folders, files, links: got.links,
    };
    fs.writeFileSync(path.join(work, 'manifest.json'), JSON.stringify(manifest), { mode: 0o600 });
    // The fastest level: most of a large agent is Git packs and media, which hardly get smaller.
    const tar = spawnSync('bash', ['-c', 'set -o pipefail; tar -cf - -C "$1" manifest.json agent | gzip -1', 'bash', work], { cwd: '/', env: tarEnv(), stdio: ['ignore', 'inherit', 'pipe'], encoding: 'utf8' });
    if (tar.status !== 0) {
      throw new Refusal('write_failed', `The file could not be written: ${tar.error?.message ?? tar.stderr.trim()}`, 'Check the free space where the file goes, and that `tar` and `gzip` are installed, then run the same command again.');
    }
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
}

// ---------------------------------------------------------------------------
// Check
// ---------------------------------------------------------------------------

const DAMAGED_NEXT = 'Do not use this file. Use another copy of it, or make a new one with `hermitd backup create`.';
const damaged = (why: string) => new Refusal('damaged', `The file did not pass the check: ${why}.`, DAMAGED_NEXT);

/** Runs `use` on the unpacked stream, cut off at `limit` bytes. */
function untar(file: string, limit: number, use: string, dir: string): string {
  const script = `set -o pipefail; gzip -dc < "$1" | head -c "$2" | { ${use}; code=$?; cat > /dev/null; exit $code; }`;
  const run = (body: string) => spawnSync('bash', ['-c', body, 'bash', file, String(limit), dir], { cwd: '/', env: tarEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const result = run(script);
  if (result.status === 0) return result.stdout;
  if (Number(run('gzip -dc < "$1" | head -c "$(($2 + 1))" | wc -c').stdout) > limit) {
    throw new Refusal('low_disk', `Unpacked, the file is larger than the ${byteText(limit)} that can be used on the disk with ${dir}.`, 'Free some space there, or use a folder on a larger disk, and run the same command again.');
  }
  throw damaged('it is cut short, is not a .tar.gz, or holds a path outside its own folder');
}

function manifestIn(dir: string): Manifest {
  let m: Manifest;
  const file = path.join(dir, 'manifest.json');
  try {
    if (!fs.lstatSync(file).isFile()) throw new Error();
    m = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { throw damaged('it has no manifest.json that can be read'); }
  if (typeof m?.format === 'number' && m.format > FORMAT) {
    throw new Refusal('newer_format', 'The file was made by a newer version of hermitd.', 'Update hermitd here with `claude plugin marketplace update hermitd`, then run the same command again.');
  }
  const mode = (n: unknown) => Number.isInteger(n);
  const text = (v: unknown) => typeof v === 'string';
  const memory = m?.memory;
  if (m?.format !== FORMAT || ![m.folders, m.files, m.links, m.left_out, m.maybe_in_use].every(Array.isArray)
    || ![m.created_at, m.plugin_version, m.name, m.folder].every(text) || !mode(m.folder_mode) || !mode(m.vanished)
    || ![m.docker, m.git, memory?.in_place].every(v => typeof v === 'boolean') || !['default', 'agent', 'outside', 'shared'].includes(memory.where)
    || ![memory.path, memory.dir].every(v => v === null || text(v))
    || ![...m.folders, ...m.files].every(e => mode(e?.mode)) || !m.links.every(e => typeof e?.target === 'string' && e.target && !e.target.includes('\0'))
    || !m.left_out.every(e => typeof e?.path === 'string' && typeof e.reason === 'string') || !m.maybe_in_use.every(e => typeof e === 'string')) {
    throw damaged('its manifest.json is not one of hermitd');
  }
  // Every path is relative, listed once, and in a folder that is listed too, so never beneath a link.
  const folders = new Set(['.']);
  const seen = new Set<string>();
  for (const { path: rel } of [...m.folders, ...m.files, ...m.links]) {
    if (typeof rel !== 'string' || rel.includes('\0') || rel.split('/').some(part => ['', '.', '..'].includes(part)) || seen.has(rel)) {
      throw damaged('its manifest.json has a path that is not allowed');
    }
    seen.add(rel);
  }
  for (const { path: rel } of m.folders) folders.add(rel);
  if (![...seen].every(rel => folders.has(path.posix.dirname(rel)))) throw damaged('its manifest.json has a path beneath something that is not a folder');
  if (!m.files.some(({ path: rel }) => rel === '.hermit/config.json') || m.links.some(({ path: rel }) => NEVER_LINKS.includes(rel))) throw damaged('it does not hold an agent, or has a link where a folder must be');
  if (memory.path !== null && !(folders.has(memory.path) && (memory.in_place || /^claude-memory(?:-copy)*$/.test(memory.path)))) throw damaged('its memory is not where it says');
  return m;
}

/** The one check, for all three commands: unpacks `file` into the new folder `dir` and compares everything with the manifest. */
function unpack(file: string, dir: string): Manifest {
  fs.mkdirSync(dir, { mode: 0o700 });
  const disk = fs.statfsSync(dir);
  const limit = Math.max(0, disk.bavail * disk.bsize - MIN_FREE_FOR_OWN);
  // By its type letter, before anything is written: a link could lead what follows it out of the folder.
  const types = untar(file, limit, 'tar -tvf - | LC_ALL=C cut -c1 | sort | uniq -c', dir).trim().split('\n').map(line => line.trim().split(' '));
  if (!types.every(([, type]) => type === '-' || type === 'd')) throw damaged('it holds a link or a special file');
  untar(file, limit, 'tar -xof - -C "$3"', dir);

  const m = manifestIn(dir);
  const agent = path.join(dir, 'agent');
  const expected = new Map<string, 'folder' | Manifest['files'][number]>([...m.folders.map(e => [e.path, 'folder'] as const), ...m.files.map(e => [e.path, e] as const)]);
  const byForm = new Map([...expected.keys()].map(rel => [rel.normalize('NFC'), rel]));
  let count = 2;
  if (fs.readdirSync(dir).sort().join() !== 'agent,manifest.json' || !fs.lstatSync(agent).isDirectory()) throw damaged('it holds something beside the agent');
  const visit = (parent: string) => {
    for (const found of fs.readdirSync(path.join(agent, parent))) {
      let rel = path.posix.join(parent, found);
      const listed = byForm.get(rel.normalize('NFC'));
      // The tar of macOS can write an accent in its other form.
      if (!expected.has(rel) && listed) { fs.renameSync(path.join(agent, rel), path.join(agent, listed)); rel = listed; }
      const entry = expected.get(rel);
      const at = path.join(agent, rel);
      const stat = fs.lstatSync(at);
      if (!entry || !(entry === 'folder' ? stat.isDirectory() : stat.isFile())) throw damaged(`${plain(rel)} is not in its list`);
      expected.delete(rel);
      count++;
      if (entry === 'folder') { visit(rel); continue; }
      const { size, sha256 } = digest(at);
      if (size !== entry.size || sha256 !== entry.sha256) throw damaged(`${plain(rel)} was changed`);
    }
  };
  visit('');
  const [missing] = expected.keys();
  if (missing !== undefined) throw damaged(`${plain(missing)} is missing`);
  if (types.reduce((sum, [n]) => sum + Number(n), 0) !== count) throw damaged('it holds the same path twice');
  return m;
}

/** Links that lead out of the agent's folder, so what they lead to is not in the file. */
function linksOutside(m: Manifest): string[] {
  return m.links.filter(({ path: rel, target }) => {
    const to = path.posix.normalize(path.posix.join(path.posix.dirname(rel), target));
    return path.isAbsolute(target) || to === '..' || to.startsWith('../');
  }).map(({ path: rel }) => rel);
}

// ---------------------------------------------------------------------------
// The commands
// ---------------------------------------------------------------------------

/** The Git repository or agent that `dir` is in, or undefined. */
function ownerOf(dir: string): string | undefined {
  for (let at = dir; ; at = path.dirname(at)) {
    // An empty `.git` is no repository: a sandbox can put one in the temporary folder for a moment.
    const git = fs.statSync(path.join(at, '.git'), { throwIfNoEntry: false });
    if ((git?.isFile() && git.size > 0) || ['.git/HEAD', '.hermit/config.json'].some(name => fs.existsSync(path.join(at, name)))) return at;
    if (at === path.dirname(at)) return;
  }
}

function realFolder(dir: string, next: string): string {
  if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Refusal('no_folder', `${dir} is not a folder.`, next);
  return fs.realpathSync(dir);
}

function memoryText({ path: rel, where, dir }: CollectedMemory, notes: boolean): string {
  if (where === 'outside') return `not in the file: it is in ${plain(String(dir))}, outside the agent's folder. Back that folder up yourself`;
  if (where === 'shared') return 'not in the file: Claude Code shares it with other folders. A copy saved earlier in .hermit/memory-mirror/ is';
  return rel && notes ? 'in the file' : 'this agent has no notes yet';
}

/** What is in a checked file and what is not, for people and for `--json`. */
function contents(m: Manifest, agent: string) {
  const warnings = ["The file can hold sign-ins, keys and conversations. Protect it like the agent's own folder."];
  if (!m.git) warnings.push(m.left_out.some(({ path: rel }) => rel === '.git')
    ? 'The Git history is not in the file, because it depends on a folder elsewhere.' : 'The folder has no Git repository, so there is no history in the file.');
  if (m.vanished) warnings.push(`${m.vanished} files were removed by the agent while it was copied.`);
  if (m.maybe_in_use.length) warnings.push(`Databases copied while they may have been in use: ${short(m.maybe_in_use)}. For a certain copy, stop what uses them and run the command again.`);
  const outside = linksOutside(m);
  if (outside.length) warnings.push(`Links that lead outside the agent's folder. They are kept, but not what they lead to: ${short(outside)}.`);
  return {
    name: m.name, folder: m.folder, created_at: m.created_at, plugin_version: m.plugin_version, docker: m.docker,
    files: m.files.length, memory: memoryText(m.memory, !!m.memory.path && hasMemory(path.join(agent, m.memory.path))),
    memory_from: m.memory.dir,
    left_out: m.left_out,
    warnings,
  };
}

const short = (paths: string[]) => paths.slice(0, 10).map(plain).join(', ') + (paths.length > 10 ? ` and ${paths.length - 10} more` : '');

const LEFT_OUT_TEXT: Record<string, string> = {
  can_be_installed_again: 'installs and caches', helper_checkout: 'helper checkouts', git_history: 'Git history of a folder in the agent', own_repository: 'projects with their own repository',
  over_100_mb: 'files over 100 MB', not_a_file: 'sockets and other special files', broken_link: 'links that lead nowhere', claude_state: "Claude Code's own state on that machine", conversations: 'Claude Code conversations',
  nightly_copies: 'the nightly private copies', git_in_another_folder: 'Git history kept in another folder', git_borrows_objects: 'Git history that needs another repository',
};

function contentLines(c: ReturnType<typeof contents>): string[] {
  const reasons = [...new Set(c.left_out.map(({ reason }) => reason as string))];
  return [
    `  Agent: ${plain(c.name)}, ${c.files} files, as of ${plain(c.created_at)}`, `  Memory: ${c.memory}`,
    ...(c.memory_from ? [`  Claude Code's folder for it: ${plain(c.memory_from)}`] : []),
    ...reasons.map(reason => `  Left out, ${LEFT_OUT_TEXT[reason] ?? plain(reason)}: ${short(c.left_out.filter(e => e.reason === reason).map(e => e.path))}`),
    ...c.warnings.map(text => `  Warning: ${text}`),
  ];
}

interface Context { cwd: string; root: string }
type Answer = { json: object; lines: string[]; next: Step[] };

/**
 * The environment that finds the notes: the Claude config folder the agent's own session used, whatever this shell uses.
 * Null when the person at the terminal says no.
 */
async function agentConfigDir(project: string, json: boolean): Promise<{ env: NodeJS.ProcessEnv; warning?: string } | null> {
  const shell = defaultConfigDir();
  const runtime = readRuntimeState(path.join(project, '.hermit/state'));
  const recorded = sessionConfigDir(runtime.kind === 'ok' ? runtime.data : null);
  if (recorded === undefined) {
    return { env: {}, ...(runtime.kind === 'missing' ? {} : { warning: `The agent has not recorded which Claude folder it uses, so this shell's was used: ${plain(shell)}. Check that it is the agent's.` }) };
  }
  const dir = recorded ?? path.join(os.homedir(), '.claude');
  // The session recorded its project folder name too, so this shell's does not count.
  const env = { CLAUDE_CONFIG_DIR: recorded ?? undefined, CLAUDE_CODE_PROJECT_DIR_NAME: undefined };
  const real = (at: string) => fs.existsSync(at) ? fs.realpathSync(at) : path.resolve(at);
  if (real(dir) === real(shell)) return { env };
  const differ = `This shell uses the Claude folder ${plain(shell)}, but the agent uses ${plain(dir)}.`;
  if (json || !process.stdin.isTTY || !process.stdout.isTTY) return { env, warning: `${differ} The agent's was used.` };
  const answer = await askWithTimeout(signal => askTerminal(`${differ}\nUse the agent's folder? [Y/n] `, signal), UPDATE_PROMPT_TIMEOUT_MS);
  return typeof answer === 'string' && /^(y|yes)?$/i.test(answer.trim()) ? { env } : null;
}

async function create(project: string, output: string | undefined, { cwd, root }: Context, json: boolean): Promise<Answer | null> {
  const name = path.basename(project).replace(/[^\p{L}\p{N}._-]/gu, '-').replace(/^[.-]+/, '') || 'agent';
  const again = 'Pass a folder outside any agent and any Git repository, for example `--output ~`.';
  const asked = output === undefined ? cwd : path.resolve(cwd, output);
  const isFolder = !!fs.statSync(asked, { throwIfNoEntry: false })?.isDirectory();
  const folder = realFolder(isFolder ? asked : path.dirname(asked), 'Make that folder first, or pass another one with `--output`.');
  if (!isFolder && fs.lstatSync(asked, { throwIfNoEntry: false })) throw new Refusal('exists', `${asked} exists already, and is never replaced.`, 'Pass another file name with `--output`.');
  const owner = isWithin(project, folder) ? project : ownerOf(folder);
  if (owner) throw new Refusal('unsafe_output', `${folder} is in ${owner}. The file holds secrets and could end up in Git there.`, again);

  const docker = isDockerProject(project, root);
  if (docker) {
    let running: number;
    try { running = runningAgents(project).length; }
    catch (error: any) { throw new Refusal('docker_unavailable', error.message, 'Start Docker, then run the same command again.'); }
    if (!running) throw new Refusal('not_running', "The agent is not running. Its memory is in a Docker volume that only the running container shows.", `cd ${quote(project)} && hermitd start`);
  }
  const config = docker ? undefined : await agentConfigDir(project, json);
  if (config === null) return null;
  const work = workFolder(folder);
  try {
    const file = path.join(work, 'file.tar.gz');
    const fd = fs.openSync(file, 'wx', 0o600);
    let result: ReturnType<typeof spawnSync>;
    try {
      const stdio = ['ignore', fd, 'pipe'] as any;
      if (!config) {
        result = spawnSync('bash', [path.join(root, 'scripts/hermitd-docker.sh'), 'run', 'agent-file', 'collect'], { cwd: project, env: { ...process.env, PWD: dockerFolder(project) ?? project }, stdio, encoding: 'utf8' });
      } else {
        result = spawnSync(process.execPath, [import.meta.path, 'collect', project], { cwd: '/', stdio, encoding: 'utf8',
          env: { ...process.env, BUN_OPTIONS: '--config=/dev/null --no-env-file', ...config.env } });
      }
    } finally { fs.closeSync(fd); }
    if (result.status !== 0) {
      const said = String(result.stderr ?? '').trim();
      let reason: any;
      try { reason = JSON.parse(said.split('\n').at(-1)!); } catch { /* not from collect */ }
      if (reason?.error) throw new Refusal(reason.error, reason.detail, reason.next);
      throw new Refusal('collect_failed', said.slice(-1000) || result.error?.message || 'The copy stopped without a reason.',
        said.includes('agent-file not found') ? 'Update the agent first with `hermitd update`, then run the same command again.' : 'Fix what it says, then run the same command again.');
    }
    const check = path.join(work, 'check');
    const c = contents(unpack(file, check), path.join(check, 'agent'));
    if (config?.warning) c.warnings.push(config.warning);
    const size = fs.statSync(file).size;

    const stamp = c.created_at.replace(/[-:]/g, '');
    let dest = isFolder ? path.join(folder, `${name}-${stamp}.tar.gz`) : path.join(folder, path.basename(asked));
    for (let n = 2; ; n++) {
      try {
        try { fs.linkSync(file, dest); }
        catch (error: any) {
          if (error.code === 'EEXIST') throw error;
          fs.copyFileSync(file, dest, fs.constants.COPYFILE_EXCL);
        }
        break;
      } catch (error: any) {
        if (error.code !== 'EEXIST') throw error;
        if (!isFolder) throw new Refusal('exists', `${dest} exists already, and is never replaced.`, 'Pass another file name with `--output`.');
        dest = path.join(folder, `${name}-${stamp}-${n}.tar.gz`);
      }
    }
    if (fs.statSync(dest).mode & 0o077) c.warnings.unshift('This disk does not keep file permissions, so others on this machine may be able to read the file. Move it to a private place.');
    return {
      json: { status: 'created', file: dest, size, checked: true, ...c },
      lines: [`Backup made and checked: ${dest} (${byteText(size)})`, ...contentLines(c)],
      next: [
        { text: 'Copy the file to a private place on another machine. On this disk alone it does not help when the disk is lost.', person: true },
        { text: 'To bring the agent back on a machine with hermitd:', run: `hermitd restore ${quote(path.basename(dest))} --target <new folder>` },
        { text: 'On a machine without it:', run: `${INSTALLER} restore ${quote(path.basename(dest))} <new folder>` },
      ],
    };
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
}

function givenFile(arg: string, cwd: string): string {
  const file = path.resolve(cwd, arg);
  if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) throw new Refusal('no_file', `There is no file ${file}.`, 'Pass the path of a file that `hermitd backup create` made.');
  try { fs.accessSync(file, fs.constants.R_OK); }
  catch { throw new Refusal('unreadable', `${file} cannot be read by this user.`, 'Run the command as the user who owns the file.'); }
  return file;
}

function verify(arg: string, { cwd }: Context): Answer {
  const file = givenFile(arg, cwd);
  let parent = path.dirname(file);
  // Beside the file, where there is room for one: the system's temporary folder can be in memory.
  try { fs.accessSync(parent, fs.constants.W_OK); } catch { parent = os.tmpdir(); }
  const work = workFolder(parent);
  try {
    const check = path.join(work, 'check');
    const c = contents(unpack(file, check), path.join(check, 'agent'));
    return {
      json: { status: 'ok', file, size: fs.statSync(file).size, ...c },
      lines: [`The file is complete: ${file}`, '  This does not say who made it. Restore only a file you trust.', ...contentLines(c)],
      next: [{ text: 'To bring the agent back:', run: `hermitd restore ${quote(file)} --target <new folder>` }],
    };
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
}

/** Puts the memory in the restored folder and points Claude Code to it. Returns what to say. */
function placeMemory(agent: string, target: string, m: Manifest): string {
  const noteFolder = (rel: string | null): rel is string => rel !== null && fs.statSync(path.join(agent, rel), { throwIfNoEntry: false })?.isDirectory() === true && hasMemory(path.join(agent, rel));
  const archived = m.memory.path;
  const free = () => {
    let to = '.hermit/memory';
    for (let n = 1; fs.lstatSync(path.join(agent, to), { throwIfNoEntry: false }); n++) to = `.hermit/memory-restored${n > 1 ? `-${n}` : ''}`;
    return to;
  };
  const move = (from: string) => {
    const to = free();
    fs.renameSync(path.join(agent, from), path.join(agent, to));
    return to;
  };
  let memory: string;
  let from = '';
  if (noteFolder(archived)) memory = m.memory.in_place ? archived : move(archived);
  // Only for memory in Claude Code's own place: in a folder the lab chose, an older copy would replace a fresh start.
  else if (!['agent', 'outside'].includes(m.memory.where) && noteFolder(MIRROR)) { memory = move(MIRROR); from = ', from the copy the nightly save kept'; }
  else {
    // Nothing to remember yet. What comes later still goes in the agent's folder: where the lab chose, else in the usual place.
    const chosen = m.memory.where === 'agent' && m.memory.dir ? path.posix.relative(m.folder, m.memory.dir) : '';
    if (archived !== null) memory = m.memory.in_place ? archived : move(archived);
    else memory = chosen && !chosen.startsWith('..') ? chosen : free();
  }
  const mirror = path.join(agent, MIRROR);
  if (noteFolder(memory) && !isWithin(mirror, path.join(agent, memory)) && !isWithin(path.join(agent, memory), mirror)) {
    fs.rmSync(mirror, { recursive: true, force: true });
    try { fs.rmdirSync(path.dirname(mirror)); } catch { /* transcripts, or not there */ }
  }

  const local = settingsIn(agent, LOCAL_SETTINGS);
  const main = settingsIn(agent, MAIN_SETTINGS);
  const write = (rel: string, value: object) => {
    const file = path.join(agent, rel);
    writeFileAtomic(file, JSON.stringify(value, null, 2) + '\n', fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : 0o600, { enforceMode: true });
  };
  fs.mkdirSync(path.join(agent, '.claude'), { recursive: true });
  write(LOCAL_SETTINGS, { ...local, autoMemoryDirectory: path.join(target, memory) });
  // It reaches only the main session, and would win there.
  if ('autoMemoryDirectory' in main) {
    delete main.autoMemoryDirectory;
    write(MAIN_SETTINGS, main);
  }
  if (noteFolder(memory)) return `restored, in ${plain(memory)}${from}`;
  if (m.memory.where === 'outside') return `not in the file: the notes were in ${plain(String(m.memory.dir))}, outside the agent's folder. New ones go to ${plain(memory)}. Copy the old ones there before you start the agent`;
  return `${m.memory.where === 'shared' ? 'not in the file, because Claude Code shared it with other folders' : 'no notes yet'}. New ones go to ${plain(memory)}`;
}

function restore(arg: string, to: string, { cwd }: Context): Answer {
  const file = givenFile(arg, cwd);
  const elsewhere = 'Pass another `--target`: a new or empty folder that is in no agent and no Git repository.';
  const wanted = path.resolve(cwd, to);
  const parent = realFolder(path.dirname(wanted), `mkdir -p ${quote(path.dirname(wanted))}`);
  const target = path.join(parent, path.basename(wanted));
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (target === parent || (stat && (!stat.isDirectory() || fs.readdirSync(target).length))) throw new Refusal('target_not_empty', `${target} is not a new or empty folder. Nothing in it was changed.`, elsewhere);
  const owner = ownerOf(parent);
  if (owner) throw new Refusal('unsafe_target', `${target} would be inside ${owner}, which is an agent or a Git repository.`, elsewhere);
  if (isWithin(defaultConfigDir(), target)) throw new Refusal('unsafe_target', `${target} is in Claude Code's own folder.`, elsewhere);

  const work = workFolder(parent);
  try {
    const check = path.join(work, 'check');
    const m = unpack(file, check);
    const agent = path.join(check, 'agent');
    const c = contents(m, agent);
    for (const entry of m.files) fs.chmodSync(path.join(agent, entry.path), entry.mode & 0o777);
    for (const entry of m.folders) fs.chmodSync(path.join(agent, entry.path), (entry.mode & 0o777) | 0o700);
    // Last, so that nothing above could go through one.
    for (const link of m.links) fs.symlinkSync(link.target, path.join(agent, link.path));

    const state = path.join(agent, '.hermit/state');
    for (const name of fs.existsSync(state) ? fs.readdirSync(state) : []) if (STALE_STATE.test(name)) fs.rmSync(path.join(state, name), { recursive: true, force: true });
    // The installed plugin puts its own commands back. The lab's stay.
    for (const rel of ['MEMORY-SEED.md', ...fs.readdirSync(SHIPPED_BIN).map(name => `bin/${name}`)]) fs.rmSync(path.join(agent, '.hermit', rel), { recursive: true, force: true });
    c.memory = placeMemory(agent, target, m);
    fs.chmodSync(agent, (m.folder_mode & 0o777) | 0o700);
    const pause = isPaused(path.join(agent, '.hermit'));
    const paused = pause.paused ? `paused${pause.until ? ` until ${pause.until}` : ', with no end'}` : 'not paused';
    const plugins = [...new Set(['.claude/settings.json', LOCAL_SETTINGS].flatMap(rel => Object.entries(readJson(path.join(agent, rel))?.enabledPlugins ?? {})
      .filter(([id, on]) => on === true && !id.startsWith('hermitd@')).map(([id]) => id)))];
    try { fs.renameSync(agent, target); }
    catch (error: any) {
      if (!['ENOTEMPTY', 'EEXIST', 'ENOTDIR'].includes(error.code)) throw error;
      throw new Refusal('target_not_empty', `Something was put in ${target} meanwhile. It was not changed.`, elsewhere);
    }

    const cd = `cd ${quote(target)} && `;
    c.warnings.push(`Approvals, access lists, reminders and open tasks are as they were on ${plain(m.created_at)}. Check them before you rely on the agent.`,
      'Hooks, settings, routines and scripts from the file run once the agent starts.');
    if (m.folder !== target) c.warnings.push(`The agent was in ${plain(m.folder)}. Its own scripts and settings can still name that folder.`);
    const next: Step[] = [
      { text: 'Stop the old agent, on its own machine. Two copies answer the same chats and do the same work twice. If you cannot reach it, replace its channel and service tokens.', run: 'hermitd stop', person: true },
      // The installer does this step itself.
      ...(process.env.HERMITD_INSTALLER ? [] : [{ text: 'Install the plugin and the host command in the new folder.', run: `${cd}claude plugin install hermitd --marketplace gtapps/hermitd --scope project && hermitd install` }]),
      ...(plugins.length ? [{ text: `Install the agent's other plugins there with \`claude plugin install <name> --scope project\`: ${short(plugins)}.${m.docker ? ' In Docker, the container installs channels and recommended plugins itself.' : ''}` }] : []),
      { text: 'If the agent used them, set up again what only the old host had: `hermitd credproxy` secrets and the connector.', person: true },
      ...(m.docker
        ? [{ text: 'Start it. Approve the Docker setup when asked.', run: `${cd}hermitd start`, person: true as const }, { text: 'Sign in to Claude.', run: `${cd}hermitd docker login`, person: true as const }]
        : [{ text: 'Sign in to Claude, with `/login`.', run: `${cd}claude`, person: true as const }, { text: 'Start it.', run: `${cd}hermitd start` }]),
      ...(pause.paused ? [{ text: 'The agent stays paused until you end the pause.', run: `${cd}.hermit/bin/hermitd-pause off`, person: true as const }] : []),
      { text: 'Check it, and ask it about something it should remember.', run: `${cd}hermitd doctor --full` },
    ];
    return {
      json: { status: 'restored', target, started: false, ...c, paused: pause.paused, ...(pause.paused && pause.until ? { paused_until: pause.until } : {}) },
      lines: [`Restored to ${target}. Nothing was started.`, ...contentLines(c), `  The agent is ${paused}.`],
      next,
    };
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
}

const USAGE: Record<string, string> = {
  create: 'hermitd backup create [name] [--output <file or folder>] [--json]',
  verify: 'hermitd backup verify <file> [--json]',
  restore: 'hermitd restore <file> --target <new folder> [--json]',
};

/** `command` on the arguments a person typed. `project` finds the agent, and takes its name from the arguments. */
export async function agentFile(command: string | undefined, args: string[], { cwd, root }: { cwd: string; root: string }, project: (args: string[]) => string): Promise<number> {
  const json = args.includes('--json');
  try {
    const usage = () => new Refusal('usage', `Usage: ${USAGE[command!] ?? 'hermitd backup create|verify'}`, `hermitd ${command === 'restore' ? 'restore' : 'backup'} --help`);
    if (!command || !USAGE[command]) throw usage();
    if (isContainer()) throw new Refusal('host_only', 'This command runs on the host, not in a container.', `Ask the person who runs the host to run it there: ${USAGE[command]}`);
    if (process.env.HERMIT_RESIDENT) throw new Refusal('person_only', 'The agent does not make or restore this file itself, because it holds every secret.', `Ask the person who runs the host to run it in a terminal: ${USAGE[command]}`);
    const flag = command === 'create' ? '--output' : command === 'restore' ? '--target' : undefined;
    let value: string | undefined;
    const rest: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--json') continue;
      if (flag && args[i] === flag && args[i + 1] && !args[i + 1].startsWith('-')) value = args[++i];
      else if (flag && args[i].startsWith(`${flag}=`) && args[i].length > flag.length + 1) value = args[i].slice(flag.length + 1);
      else if (args[i].startsWith('-')) throw usage();
      else rest.push(args[i]);
    }
    if (command === 'create' ? rest.length > 1 : rest.length !== 1 || (command === 'restore' && !value)) throw usage();
    const context = { cwd, root };
    let answer: Answer;
    if (command === 'create') {
      let dir: string;
      try { dir = project(rest); }
      catch (error: any) { throw new Refusal('no_agent', error.message, 'Run `hermitd list` for the names, and pass one, or run the command in the agent\'s folder.'); }
      const made = await create(dir, value, context, json);
      if (!made) { console.log('[hermit] Stopped, nothing was made.'); return 0; }
      answer = made;
    } else answer = command === 'verify' ? verify(rest[0], context) : restore(rest[0], value!, context);
    if (json) printJson({ ...answer.json, next: answer.next });
    else {
      console.log(answer.lines.join('\n'));
      console.log('\nNext:');
      answer.next.forEach(({ text, run, person }, i) => console.log(`${i + 1}. ${person ? '(a person) ' : ''}${text}${run ? `\n     ${run}` : ''}`));
    }
    return 0;
  } catch (error: any) {
    const { token, message, next } = error instanceof Refusal ? error
      : { token: 'failed', message: String(error?.message ?? error), next: 'Fix what it says, then run the same command again.' };
    if (json) printJson({ error: token, detail: message, next });
    else console.error(`[hermit] ${message}\nNext: ${next}`);
    return 1;
  }
}

if (import.meta.main) {
  const [command, project = process.cwd()] = process.argv.slice(2);
  try {
    if (command !== 'collect' || process.env.HERMIT_RESIDENT) throw new Refusal('person_only', 'This script is run by `hermitd backup create` on the host.', 'Ask the person who runs the host to run `hermitd backup create` in a terminal.');
    collect(project);
  } catch (error: any) {
    const reason = error instanceof Refusal ? error : { token: 'failed', message: String(error?.message ?? error), next: 'Fix what it says, then run the same command again.' };
    console.error(JSON.stringify({ error: reason.token, detail: reason.message, next: reason.next }));
    process.exitCode = 1;
  }
}
