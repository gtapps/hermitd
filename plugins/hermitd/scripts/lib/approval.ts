import { hostInstall, hostRemedy } from './host-install';
import { generatedHeader, pluginVersion } from '../render-docker-templates';
import { cmpSemver } from './semver';
import { bunProblem } from './host-bun';
import { readHermitMeta } from './plugin-siblings';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseEnv } from 'node:util';
import { assertOutside, inside, storeDir } from './credproxy';
import { deriveRenderInputs } from './derive-render-inputs';
import { sha256 } from './hash';
import { acquireLockWithWait, releaseLock } from './lockfile';
import { writeFileAtomic } from './md-write';
import { SECURITY_FILES, isLink, writeExclusive } from './security-files';
import { askTerminal, askWithTimeout, UPDATE_PROMPT_TIMEOUT_MS } from './terminal-prompt';

export const composeNames: readonly string[] = ['docker-compose.hermit.yml', 'docker-compose.security.yml', 'docker-compose.override.yml'];
const dockerfile = 'Dockerfile.hermit';
const entrypoint = 'docker-entrypoint.hermit.sh';
const configName = '.hermit/config.json';
const buildHook = 'docker-build.hermit-local.sh';
const netguardDir = '.hermit/docker';
export const contextsName = 'docker-compose.host-contexts.yml';

type Values = Record<string, unknown>;
type RecordFile = {
  applied: string;
  digest: string;
  files: Record<string, string>;
  env: Record<string, string>;
  values: Values;
};
type ApprovalOptions = {
  configRoot?: string;
  waitMs?: number;
  timeoutMs?: number;
  prompt?: (question: string, signal: AbortSignal) => string | Promise<string>;
  report?: (message: string) => void;
};
export const HOST_BEHIND = 42;
export type ApprovalResult = { code: typeof HOST_BEHIND; reason: 'host_behind'; applied?: undefined; unchanged?: undefined } |
  { code: 0; applied?: string; unchanged?: true } |
  { code: 1; reason: 'cancelled' | 'declined' | 'timeout' | 'no_tty' | 'lock_busy' | 'bun_below_floor'; applied?: undefined; unchanged?: undefined };

export function approvalStore(project: string, configRoot?: string): string {
  const credentials = storeDir(project, configRoot);
  return path.resolve(path.dirname(credentials), '..', 'approvals', path.basename(credentials));
}

function physicalPath(file: string): string {
  try { return fs.realpathSync(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || file === path.dirname(file)) throw error;
    return path.join(physicalPath(path.dirname(file)), path.basename(file));
  }
}

function readRecord(store: string): RecordFile | undefined {
  try {
    const record = JSON.parse(fs.readFileSync(path.join(store, 'record.json'), 'utf8')) as RecordFile;
    if (!/^set-[A-Za-z0-9]+$/.test(record.applied)) throw new Error('Invalid Docker approval record');
    return record;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

export function appliedSet(project: string, configRoot?: string): string | undefined {
  const store = physicalPath(approvalStore(project, configRoot));
  try { assertOutside(store, fs.realpathSync(project)); }
  catch { return; }
  const record = readRecord(store);
  return record && path.join(store, record.applied);
}

function fileBytes(file: string): Buffer | undefined {
  let fd: number;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error('Docker input is not a regular file: ' + path.basename(file));
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}

// A build-context input that is a symbolic link is kept as a link, as Docker sends it:
// the host never copies the link's target into the image's build context.
function linkText(file: string): Buffer | undefined {
  try { return fs.lstatSync(file).isSymbolicLink() ? Buffer.from('symbolic link -> ' + fs.readlinkSync(file) + '\n') : undefined; }
  catch { return; }
}

function netguardFiles(project: string, dir = netguardDir): string[] {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(path.join(project, dir), { withFileTypes: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return entries.flatMap(entry => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? netguardFiles(project, file) : [file];
  }).sort();
}

function writeCopy(set: string, name: string, bytes: Buffer | string): void {
  const file = path.join(set, name);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, bytes, { mode: 0o600 });
}

function renderCopy(set: string, inputs: ReturnType<typeof deriveRenderInputs>): boolean {
  if (!inputs || !fs.existsSync(path.join(set, dockerfile))) return false;
  const result = spawnSync(process.execPath, [path.resolve(import.meta.dir, '../render-docker-templates.ts'), set], {
    cwd: '/', encoding: 'utf8',
  });
  if (result.status !== 0) throw new Error('Docker file render failed: ' + (result.stderr || result.stdout || result.error?.message || 'no output').trim());
  const report = JSON.parse(result.stdout);
  if (report.reason === 'newer_renderer') throw new Error('Unrecognized newer Docker header');
  if (report.status === 'skipped') return false;
  for (const file of [dockerfile, composeNames[0], 'docker-entrypoint.hermit.sh']) {
    const dest = path.join(set, file);
    if (fs.existsSync(dest) && !linkText(dest)) fs.chmodSync(dest, 0o600);
  }
  return true;
}

type SecurityRender = 'rendered' | 'disabled' | 'skipped';

/** Render the netguard files inside the frozen copy from its config; the credential store stays the real project's. */
function renderSecurityCopy(set: string, project: string): { status: SecurityRender; reason?: string } {
  const result = spawnSync(process.execPath, [path.resolve(import.meta.dir, '../render-security-overlay.ts'), 'render', set, '--store-project', project], {
    cwd: '/', encoding: 'utf8',
  });
  if (result.status !== 0) throw new Error('Docker security render failed: ' + (result.stdout || result.stderr || result.error?.message || 'no output').trim());
  return JSON.parse(result.stdout);
}

function trackedValues(config: Values, inputs: ReturnType<typeof deriveRenderInputs>): Values {
  const enabled = (value: unknown) => (value as { enabled?: boolean } | null)?.enabled !== false;
  const security = ((config.docker as Values | undefined)?.security ?? {}) as Values;
  return {
    // Inputs of the rendered netguard files, which are not tracked by bytes once rendered.
    'docker.security.network': security.network,
    'docker.security.resources': security.resources,
    'docker.security.audit': security.audit,
    'docker.security.credential_proxy': security.credential_proxy,
    'docker.packages': inputs?.packages,
    'docker.network_mode': inputs?.networkMode,
    'docker.git_identity_mount': inputs?.gitIdentityMount,
    'docker.fleet_mesh': inputs?.fleetMesh,
    'browser.chrome': inputs?.browser,
    'docker.security.managed_ceiling': inputs?.managedCeiling,
    'channel mounts': inputs?.channels,
    'channel plugins': inputs?.channelPlugins,
    'browser.port': inputs?.browserPort,
    'browser.link_port': inputs?.linkPort,
    // Adds the Cloudflare hosts to the rendered netguard allowlist. Absent while off, so no approval changes.
    'browser.temporary_links': (config.browser as Values | undefined)?.temporary_links === true || undefined,
    'browser.enabled': enabled(config.browser),
    'transcription.enabled': enabled(config.transcription),
  };
}

function trackEnvironment(envBytes: Buffer, compose: string[]): Record<string, string> {
  const values = parseEnv(envBytes.toString());
  const refs = new Set<string>();
  for (const text of compose) {
    for (const match of text.matchAll(/\$\$|\$\{?([a-zA-Z_][a-zA-Z0-9_]*)/g)) {
      if (match[1] && match[1] !== 'HERMIT_GH_TOKEN') refs.add(match[1]);
    }
  }
  return Object.fromEntries([...refs].sort().flatMap(key => {
    const value = values[key];
    return Object.hasOwn(values, key) && value !== undefined ? [[key, sha256(value)]] : [];
  }));
}

// The host side of a mount: a path before a `:` that is not part of `${NAME:-x}`, or a `source` or `device`.
const pathPart = String.raw`(?:[^\s'"=:,[]|:(?=[-?+]))*?`;
const hostPath = String.raw`${pathPart}(\.claude\.local(?:/channels(?:/[\w.-]+)*)?)/?(?:\$${pathPart})?`;
const channelMounts = new RegExp(String.raw`(?:^|[\s'"[,])${hostPath}:(?![-?+])|\b(?:source|device)['"]?\s*:\s*['"]?${hostPath}(?=['"\s,}]|$)`, 'gm');

/**
 * A channel folder that the Compose files in `set` mount is a real folder or a link to one inside the
 * project. For a mount of `.claude.local` itself, only that folder is looked at.
 */
function assertChannelFolders(project: string, set: string): void {
  const compose = composeNames.map(name => fileBytes(path.join(set, name))?.toString() ?? '').join('\n');
  for (const [, short, long] of compose.matchAll(channelMounts)) {
    const relative = short ?? long;
    let folder = project;
    for (const part of relative.split('/')) {
      folder = path.join(folder, part);
      if (!isLink(folder)) continue;
      let target: string | undefined;
      try { target = fs.realpathSync(folder); } catch {}
      if (target && inside(target, project)) continue;
      throw new Error(path.relative(project, folder) + ' is a link that does not lead to a folder inside the project. Replace it with a real folder.');
    }
  }
}

function present(set: string, name: string): boolean {
  return (linkText(path.join(set, name)) ?? fileBytes(path.join(set, name))) !== undefined;
}

function fileDigests(set: string, names: string[]): [string, string | null][] {
  return names.map(name => {
    const file = path.join(set, name);
    const data = linkText(file) ?? fileBytes(file);
    return [name, data === undefined ? null : sha256(data)];
  });
}

function digestSet(set: string): string {
  return sha256(JSON.stringify(fileDigests(set, [...composeNames, dockerfile, entrypoint, buildHook, configName, '.env', ...netguardFiles(set)])));
}

/** Build inputs only: the config counts through its tracked values, so a version stamp alone is no change. */
function buildInputsDigest(set: string): string {
  const file = path.join(set, configName);
  const bytes = fileBytes(file);
  const values = bytes === undefined ? null : trackedValues(JSON.parse(bytes.toString()) ?? {}, deriveRenderInputs(file));
  return sha256(JSON.stringify([fileDigests(set, [...composeNames, dockerfile, entrypoint, buildHook, '.env', ...netguardFiles(set)]), values]));
}

function buildContexts(set: string, converted: boolean): string {
  const contexts: Record<string, { build: { context: string } }> = {};
  if (converted) contexts.hermit = { build: { context: set } };
  if (present(set, composeNames[1]) && present(set, path.join(netguardDir, 'Dockerfile.hermit-netguard'))) {
    contexts['hermit-netguard'] = { build: { context: path.join(set, netguardDir) } };
  }
  return JSON.stringify(Object.keys(contexts).length ? { services: contexts } : {}, null, 2) + '\n';
}

const snapshots = [dockerfile, composeNames[0]];

function renderer(data?: Buffer): string | undefined {
  return data?.subarray(0, 128).toString().match(/^# Generated by hermitd (\d+\.\d+\.\d+)/)?.[1];
}

function newerVersion(read: (name: string) => Buffer | undefined, host: string, approved?: string) {
  // Project snapshots can predate the last host render. Check both before replacing it.
  const versions = snapshots.map(name => renderer(read(name)));
  if (approved) versions.push(...snapshots.map(name => renderer(fileBytes(path.join(approved, name)))));
  return versions.reduce<string | undefined>((latest, version) =>
    version && cmpSemver(version, latest ?? host) > 0 ? version : latest, undefined);
}

function equivalent(data: Buffer, old: Buffer): boolean {
  if (data.equals(old)) return true;
  const body = (bytes: Buffer) => {
    const version = renderer(bytes);
    if (!version) return;
    const header = Buffer.from(generatedHeader(version));
    if (bytes.subarray(0, header.length).equals(header)) return bytes.subarray(header.length);
  };
  const previous = body(old);
  return !!previous && body(data)?.equals(previous) === true;
}

// The contexts overlay embeds the absolute set path, so digestSet excludes it.
function intact(set: string, record: RecordFile): boolean {
  const converted = !!renderer(fileBytes(path.join(set, dockerfile)));
  return digestSet(set) === record.digest &&
    fileBytes(path.join(set, contextsName))?.equals(Buffer.from(buildContexts(set, converted))) === true;
}

export function liveInputsMatch(project: string, approved: string): boolean {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-inputs-'));
  try {
    const { incompatible } = collect(project, scratch, approved);
    if (incompatible) return false;
    return buildInputsDigest(scratch) === buildInputsDigest(approved);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function collect(project: string, set: string, approved?: string, host = pluginVersion()): RecordFile & { newer?: string; incompatible: boolean; security: SecurityRender; reason?: string } {
  const netguard = netguardFiles(project);
  const names = [...composeNames, dockerfile, entrypoint, buildHook, configName, '.env', ...netguard];
  const buildOnly = new Set([entrypoint, buildHook, ...netguard]);
  const bytes = new Map<string, Buffer>();
  for (const name of names) {
    const source = path.join(project, name);
    const link = buildOnly.has(name) ? linkText(source) : undefined;
    const data = link ?? fileBytes(source);
    if (data === undefined) continue;
    bytes.set(name, data);
    if (link) {
      fs.mkdirSync(path.dirname(path.join(set, name)), { recursive: true, mode: 0o700 });
      fs.symlinkSync(fs.readlinkSync(source), path.join(set, name));
    } else writeCopy(set, name, data);
  }
  if (!bytes.has(composeNames[0])) throw new Error('No docker-compose.hermit.yml found in ' + project);
  const env = bytes.get('.env') ?? Buffer.alloc(0);
  if (!bytes.has('.env')) writeCopy(set, '.env', env);
  const inputs = deriveRenderInputs(path.join(set, configName));
  const config = JSON.parse(bytes.get(configName)?.toString() ?? '{}') ?? {};
  const newer = newerVersion(name => bytes.get(name), host, approved);
  let incompatible = false;
  if (newer) {
    // A normal render seeds a missing entrypoint. A skipped render must do the same.
    if (inputs && !bytes.has(entrypoint)) {
      const template = path.resolve(import.meta.dir, '../../state-templates/docker/docker-entrypoint.hermit.sh.template');
      writeCopy(set, entrypoint, fs.readFileSync(template));
    }
    for (const name of snapshots) {
      const current = bytes.get(name);
      const old = approved && fileBytes(path.join(approved, name));
      if (!current || !old || !equivalent(current, old)) incompatible = true;
      else writeCopy(set, name, old);
    }
  }
  const rendered = !newer && renderCopy(set, inputs);
  if (!bytes.has(entrypoint)) {
    const seeded = fileBytes(path.join(set, entrypoint));
    if (seeded) bytes.set(entrypoint, seeded);
  }
  // A generated Dockerfile does not confer ownership of a hand-written Compose file.
  const customCompose = rendered && !renderer(bytes.get(composeNames[0]));
  if (customCompose) writeCopy(set, composeNames[0], bytes.get(composeNames[0])!);
  // From here on the set is read, not the project: the render may have added, replaced or removed files.
  const security = renderSecurityCopy(set, project);
  const generated = new Set(security.status === 'skipped' ? [] : SECURITY_FILES);
  const converted = !!renderer(bytes.get(dockerfile));
  writeCopy(set, contextsName, buildContexts(set, converted));

  // Rendered files are tracked through their config inputs; the operator's own files by bytes.
  const tracked = [composeNames[1], composeNames[2], entrypoint, buildHook, ...netguard].filter(name => !generated.has(name));
  if (newer) {
    // The pair may have only one generated member. Keep tracking the other by bytes.
    tracked.push(...snapshots.filter(name => !renderer(bytes.get(name))));
  } else if (!rendered) tracked.push(...snapshots);
  if (customCompose) tracked.push(composeNames[0]);
  const files = Object.fromEntries(tracked.flatMap(name => {
    const data = bytes.get(name);
    return data === undefined ? [] : [[name, sha256(data)]];
  }));
  const compose = composeNames.map(name => fileBytes(path.join(set, name))?.toString('utf8') ?? '');
  if (newer && approved) {
    // Compare the entire rendered recipe, including files added or removed by either
    // renderer. Config and .env remain reviewed through values and referenced keys.
    const recipe = [...composeNames, dockerfile, entrypoint, buildHook, ...new Set([...netguardFiles(set), ...netguardFiles(approved)])];
    const prior = fileDigests(approved, recipe);
    if (fileDigests(set, recipe).some(([, hash], i) => hash !== prior[i][1])) incompatible = true;
  }
  const digest = digestSet(set);
  return { newer, incompatible, applied: path.basename(set), digest, files, env: trackEnvironment(env, compose), values: trackedValues(config, inputs), security: security.status, reason: security.reason };
}

function changedKeys(before: Values, after: Values): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(key => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
}

function visible(text: string): string {
  return text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, c => '\\x' + c.charCodeAt(0).toString(16).padStart(2, '0'));
}

function warnCompose(before: string, after: string, report: (message: string) => void): void {
  const existing = new Set(before.split('\n'));
  const keys = new Set<string>();
  for (const line of after.split('\n')) {
    if (existing.has(line)) continue;
    for (const match of line.matchAll(/(?:^|[,{])\s*['"]?(include|extends|additional_contexts|provider)['"]?\s*:/g)) keys.add(match[1]);
  }
  for (const key of keys) {
    report(key === 'provider' ? 'Docker will run a program on the host for this provider.'
      : 'Docker will read another file for ' + key + ' that the approval check does not cover.');
  }
}

function diffInput(file: string): Buffer | undefined {
  if (file === '/dev/null') return Buffer.alloc(0);
  try { return fileBytes(file); } catch { return; }
}

function showFiles(changed: string[], oldSet: string, set: string, report: (message: string) => void): void {
  const warnings = new Set<string>();
  for (const name of changed) {
    const before = path.join(oldSet, name);
    const after = path.join(set, name);
    const oldFile = fs.existsSync(before) ? before : '/dev/null';
    const newFile = fs.existsSync(after) ? after : '/dev/null';
    const oldLink = linkText(before);
    const newLink = linkText(after);
    if (oldLink || newLink) {
      report(name + ': ' + (oldLink?.toString().trim() ?? 'file') + ' -> ' + (newLink?.toString().trim() ?? 'file'));
      continue;
    }
    const oldText = diffInput(oldFile);
    const newText = diffInput(newFile);
    // An unreadable or binary file gets no line diff, as with `diff -u`, so the operator compares it directly.
    if (oldText === undefined || newText === undefined || oldText.includes(0) || newText.includes(0)) {
      report('Compare ' + oldFile + ' and ' + newFile);
    } else {
      const patch = Bun.diff.createPatch(oldText.toString('utf8'), newText.toString('utf8'), { oldFileName: oldFile, newFileName: newFile });
      if (patch) report(patch.trimEnd());
      // Bytes that are not UTF-8 decode alike, so a change in them leaves the patch empty.
      else if (!oldText.equals(newText)) report('Compare ' + oldFile + ' and ' + newFile);
    }
    if (composeNames.includes(name)) {
      warnCompose((oldText ?? fs.readFileSync(oldFile)).toString('utf8'), (newText ?? fs.readFileSync(newFile)).toString('utf8'), line => warnings.add(line));
    }
  }
  for (const warning of warnings) report(warning);
}

// What the host approved and deployed, for doctor and the chat notice. It sits in agent-writable
// state, so it only reports: a hidden notice never applies a change the operator did not approve.
const noteName = '.hermit/state/docker-approval.json';
export type ApprovalNote =
  | { status: 'pending'; at: string; changed: string[]; candidate: string; notified: boolean; doctor_requested?: boolean; deployed?: string }
  | { status: 'approved'; at: string; approved: string; security: string; deployed?: string };

export function readApprovalNote(project: string): ApprovalNote | null {
  try {
    const note = JSON.parse(fs.readFileSync(path.join(project, noteName), 'utf8'));
    const valid = note?.status === 'pending' ? typeof note.candidate === 'string'
      : note?.status === 'approved' && typeof note.approved === 'string';
    return valid ? note : null;
  } catch { return null; }
}

export type DeploymentState = 'approval_required' | 'approved_not_deployed' | 'deployed';
/** The Docker inputs as the host's last lifecycle check left them; null without a record. */
export function deploymentState(project: string): DeploymentState | null {
  const note = readApprovalNote(project);
  if (!note) return null;
  if (note.status === 'pending') return 'approval_required';
  return note.deployed === note.approved ? 'deployed' : 'approved_not_deployed';
}

/** The next step once an approved set has not started yet. */
export const APPLY_APPROVED = 'Run `hermitd restart --build` on the host to apply it (`hermitd start --build` if the agent is stopped), or rerun `hermitd update` if an update stopped for approval.';

/** Physical-path checked, exclusive temp file plus rename; a failure never changes the command's outcome. */
function writeApprovalNote(project: string, note: ApprovalNote): void {
  try {
    const real = fs.realpathSync(project);
    const dir = path.join(real, '.hermit', 'state');
    if (fs.realpathSync(dir) !== dir) return;
    writeExclusive(path.join(dir, path.basename(noteName)), JSON.stringify(note) + '\n', 0o644);
  } catch {}
}

/**
 * Record that the pending candidate's notice reached chat, that the doctor fallback was
 * requested for it, or that an approved set is now running. Returns whether the note changed,
 * so a caller asks for the doctor fallback once per candidate.
 */
export function markApprovalNote(project: string, mark: 'notified' | 'doctor_requested' | 'deployed', value: string): boolean {
  const note = readApprovalNote(project);
  if (note?.status === 'pending' && note.candidate === value && mark !== 'deployed' && !note[mark]) {
    writeApprovalNote(project, { ...note, [mark]: true });
    return true;
  }
  if (mark === 'deployed' && note?.status === 'approved' && note.approved === value && note.deployed !== value) {
    writeApprovalNote(project, { ...note, deployed: value });
    return true;
  }
  return false;
}

/** A pending candidate whose notice has not reached chat yet. */
export function unannouncedCandidate(project: string): string | undefined {
  const note = readApprovalNote(project);
  return note?.status === 'pending' && !note.notified ? note.candidate : undefined;
}

function approvedNote(project: string, set: string, security: SecurityRender, reason?: string): void {
  // A pending note carries the running set too, so a reverted change still reads as running.
  const deployed = readApprovalNote(project)?.deployed;
  writeApprovalNote(project, {
    status: 'approved', at: new Date().toISOString(), approved: set,
    security: security === 'skipped' ? `skipped:${reason}` : security, ...(deployed ? { deployed } : {}),
  });
}

/** A change waits for approval. An operator who answered N at a terminal is not sent a notice. */
function pendingNote(project: string, changed: string[], candidate: string, refused: boolean): void {
  const before = readApprovalNote(project);
  // Same candidate: keep what was already sent or requested for it.
  const same = before?.status === 'pending' && before.candidate === candidate ? before : undefined;
  writeApprovalNote(project, {
    status: 'pending', at: new Date().toISOString(), changed, candidate,
    notified: refused || same?.notified === true, ...(same?.doctor_requested ? { doctor_requested: true } : {}),
    ...(before?.deployed ? { deployed: before.deployed } : {}),
  });
}

function reviewChanges(previous: RecordFile | undefined, old: string | undefined, next: RecordFile, candidate: string) {
  if (previous && old && !Object.hasOwn(previous.files, entrypoint)) {
    const file = path.join(old, entrypoint);
    const data = linkText(file) ?? fileBytes(file);
    if (data !== undefined) previous.files[entrypoint] = sha256(data);
  }
  if (previous && old) {
    for (const name of snapshots) {
      if (!!previous.files[name] !== !!next.files[name]) {
        const prior = fileBytes(path.join(old, name));
        const current = fileBytes(path.join(candidate, name));
        if (prior && current && renderer(prior) && equivalent(current, prior)) {
          if (next.files[name]) previous.files[name] = next.files[name];
          else delete previous.files[name];
        }
      }
    }
  }
  const files = previous ? changedKeys(previous.files, next.files) : Object.keys(next.files);
  const env = previous ? changedKeys(previous.env, next.env) : Object.keys(next.env);
  const values = previous ? changedKeys(previous.values, next.values) : Object.keys(next.values).filter(key => next.values[key] !== undefined);
  const names = [...files, ...env.map(key => '.env ' + key), ...values];
  return { files, env, values, names };
}

export function newerSnapshot(project: string, host = pluginVersion(), configRoot?: string) {
  return newerVersion(name => fileBytes(path.join(project, name)), host, appliedSet(project, configRoot));
}

export function behindMessage(version: string, project: string) {
  let remedy = process.env.HERMIT_HOST_REMEDY;
  if (!remedy) {
    // Direct Docker wrapper invocations bypass the host CLI's installation lookup.
    try { remedy = hostRemedy(hostInstall(fs.realpathSync(project))); }
    catch { remedy = 'claude plugin list --json'; }
  }
  return `[hermit] Host core ${pluginVersion()} is behind Docker renderer ${version}. Run \`${remedy}\` in the project on the host.`;
}

// Read-only preflight for doctor, stopped restart and an update about to take the stack down.
// The locked approval still checks the frozen bytes again before accepting a candidate.
export function rendererCheck(project: string, host = pluginVersion()) {
  const version = newerSnapshot(project, host);
  if (!version) return;
  const store = physicalPath(approvalStore(project));
  try { assertOutside(store, project); } catch { return { version, blocked: true }; }
  const record = readRecord(store);
  if (!record) return { version, blocked: true };
  const old = path.join(store, record.applied);
  if (!intact(old, record)) return { version, blocked: true };
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-review-'));
  try {
    const next = collect(project, scratch, old, host);
    const blocked = next.incompatible || (next.digest !== record.digest &&
      reviewChanges(record, old, next, scratch).names.length > 0);
    return { version, blocked };
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
}

export async function approveProject(project: string, options: ApprovalOptions = {}): Promise<ApprovalResult> {
  project = fs.realpathSync(project);
  const report = (message: string) => (options.report ?? console.log)(visible(message));
  const behind = (version: string): ApprovalResult => {
    report(behindMessage(version, project));
    return { code: HOST_BEHIND, reason: 'host_behind' };
  };
  const store = physicalPath(approvalStore(project, options.configRoot));
  try { assertOutside(store, project); }
  catch {
    const version = newerSnapshot(project, pluginVersion(), options.configRoot);
    if (version) return behind(version);
    assertChannelFolders(project, project);
    report('[hermit] Warning: the Docker approval store is inside the project. This run uses project files without recording approval.');
    return { code: 0 };
  }
  fs.mkdirSync(store, { recursive: true, mode: 0o700 });
  fs.chmodSync(store, 0o700);
  const lock = path.join(store, 'approval.lock');
  if (!acquireLockWithWait(lock, options.waitMs ?? 3000)) {
    report('[hermit] Another Docker lifecycle command or hermitd approve is checking ' + project + '.');
    return { code: 1, reason: 'lock_busy' };
  }

  let candidate: string | undefined;
  try {
    const previous = readRecord(store);
    candidate = fs.mkdtempSync(path.join(store, 'set-'));
    const old = previous && path.join(store, previous.applied);
    const { newer, incompatible, security, reason, ...next } = collect(project, candidate, old);
    assertChannelFolders(project, candidate);
    if (newer && (!previous || !old || incompatible || !intact(old, previous))) return behind(newer);
    if (previous?.digest === next.digest) {
      if (newer && !process.env.HERMIT_RENDERER_WARNED) report(behindMessage(newer, project));
      // Unchanged inputs, including a reverted change: any pending notice is settled.
      approvedNote(project, previous.applied, security, reason);
      return { code: 0, applied: path.join(store, previous.applied), unchanged: true };
    }
    const { files, env, values, names } = reviewChanges(previous, old, next, candidate);
    if (newer && names.length) return behind(newer);
    if (newer && !process.env.HERMIT_RENDERER_WARNED) report(behindMessage(newer, project));
    if (previous && names.length) {
      const prompt = options.prompt ?? (process.stdin.isTTY && process.stdout.isTTY ? askTerminal : undefined);
      if (!prompt) {
        report('Changed: ' + names.join(', ') + '. Run hermitd approve in a terminal.');
        pendingNote(project, names, next.digest, false);
        return { code: 1, reason: 'no_tty' };
      }
      const required = readHermitMeta(path.resolve(import.meta.dir, '../..')).required_bun_version;
      const problem = bunProblem(required, Bun.version, process.execPath);
      if (problem) {
        report(problem.text);
        pendingNote(project, names, next.digest, true);
        return { code: 1, reason: 'bun_below_floor' };
      }
      const oldSet = path.join(store, previous.applied);
      // A changed security value changes the rendered rules and overlay, which are not tracked by bytes.
      const rules = values.some(key => key.startsWith('docker.security.') && key !== 'docker.security.managed_ceiling')
        ? SECURITY_FILES.filter(name => !files.includes(name) && (present(oldSet, name) || present(candidate!, name))) : [];
      showFiles([...files, ...rules], oldSet, candidate, report);
      for (const key of values) report(key + ': ' + (JSON.stringify(previous.values[key]) ?? '(unset)') + ' -> ' + (JSON.stringify(next.values[key]) ?? '(unset)'));
      for (const key of env) report('.env ' + key + ' changed');
      const answer = await askWithTimeout(signal => prompt('Apply these changes? Type y and press Enter to approve. [y/N] ', signal),
        options.timeoutMs ?? UPDATE_PROMPT_TIMEOUT_MS);
      if (answer?.trim().toLowerCase() !== 'y') {
        report(answer === null ? 'Cancelled, nothing was applied.' : 'Nothing was applied. Last approved copies: ' + oldSet);
        pendingNote(project, names, next.digest, true);
        return { code: 1, reason: answer === undefined ? 'timeout' : answer === null ? 'cancelled' : 'declined' };
      }
    }

    writeFileAtomic(path.join(store, 'record.json'), JSON.stringify(next, null, 2) + '\n', 0o600);
    const applied = candidate;
    candidate = undefined;
    // Keep the new set and the one before it (a command already building from it), drop the rest.
    const keep = new Set([path.basename(applied), previous?.applied]);
    for (const name of fs.readdirSync(store)) {
      if (name.startsWith('set-') && !keep.has(name)) fs.rmSync(path.join(store, name), { recursive: true, force: true });
    }
    if (!previous) report('Recorded Docker approval baseline: ' + (names.length ? names.join(', ') : composeNames[0]) + '.');
    approvedNote(project, path.basename(applied), security, reason);
    return { code: 0, applied };
  } finally {
    if (candidate) fs.rmSync(candidate, { recursive: true, force: true });
    releaseLock(lock);
  }
}
