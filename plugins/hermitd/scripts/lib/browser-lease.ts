import { displayDriver, type DisplayDriver, type Mode } from './browser-size';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { hermitDir } from './cc-compat';
import { browserDeployment, browserProfile, type BrowserDeployment } from './browser-runtime';
import { acquireLockWithWait, releaseLock } from './lockfile';
import { writeFileAtomic } from './md-write';
import { mutateTask, pendingDecision, readTasks } from './tasks';

export const BROWSER_IDLE_MS = 15 * 60 * 1000;
// `waiting_on` is the login or holder the queued task was told to wait for, which its record keeps as `waiting_label`.
interface Waiter { task: string; waiting_on: string }
export const HUMAN_IDLE_MS = 30 * 60 * 1000;
/** Holds the lease while the display closes an idle Chrome, so a claim in that window queues. */
export const IDLE_CLOSE_HOLDER = 'idle-close';
export interface HumanLease {
  login: string; generation: number; task: string | null; waiting_since: string | null;
  since: number; disconnected_at: number | null;
}
export interface BrowserEvent {
  id: string; reason: 'hand_back' | 'released' | 'expired' | 'browser_lost';
  task: string | null; waiting_since: string | null;
}
export interface PendingStore {
  task: string; name: string; file: string; placeholder: string; handed_back: boolean;
}
export interface BrowserLease {
  display?: { original: ReturnType<DisplayDriver['capture']>; switching: boolean; ending?: BrowserEvent['reason'] };
  holder: string | null; expires_at: number; waiters: Waiter[];
  epoch: number; human: HumanLease | null; pending: BrowserEvent[]; pending_store?: PendingStore;
  /** Last time a held claim was released, so the idle close sees a claim that came and went between checks. */
  released_at?: number;
}

export function browserEventSequence(id: string): number {
  const sequence = Number(id.split('-')[0]);
  if (!Number.isSafeInteger(sequence) || sequence < 1) throw new Error('invalid_browser_event');
  return sequence;
}

export function browserEventCursor(dir: string): number {
  try {
    const { sequence } = JSON.parse(fs.readFileSync(path.join(dir, 'state/browser-events.cursor.json'), 'utf8'));
    if (!Number.isSafeInteger(sequence) || sequence < 0) throw new Error('invalid_browser_cursor');
    return sequence;
  } catch (error: any) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
}

/**
 * Chrome for Testing's managed persistent profile, never a named headless session.
 * On a fleet mesh, peers share the PID namespace and the profile path; only this container's mount namespace is ours.
 * A host profile path is per project, and a sandboxed caller there has its own mount namespace, so hosts skip the check.
 */
export function persistentChromeAlive(dir = hermitDir(), deployment = browserDeployment(dir), mountNs = (pid: string) => fs.readlinkSync(`/proc/${pid}/ns/mnt`)): boolean {
  if (deployment === 'docker_host') return true;
  return persistentChromePid(dir, deployment, mountNs) !== undefined;
}
/** True when the agent's running browser started from a binary since replaced on disk, as a package upgrade does. */
export function persistentChromeReplaced(dir = hermitDir(), deployment = browserDeployment(dir), exe = (pid: string) => fs.readlinkSync(`/proc/${pid}/exe`)): boolean {
  const pid = persistentChromePid(dir, deployment);
  if (pid === undefined) return false;
  try { return exe(pid).endsWith(' (deleted)'); } catch { return false; }
}
export function chromeArguments(command: string): string[] {
  const argv = command.split('\0');
  return argv.length === 2 ? argv[0].split(/ (?=--)/) : argv;
}
function persistentChromePid(dir: string, deployment: BrowserDeployment, mountNs = (pid: string) => fs.readlinkSync(`/proc/${pid}/ns/mnt`)): string | undefined {
  const profile = browserProfile(dir, deployment);
  let own: string | null = null;
  if (deployment === 'container') try { own = mountNs('self'); } catch {}
  return fs.readdirSync('/proc').find(pid => {
    if (!/^\d+$/.test(pid)) return false;
    try {
      // Chrome 159 can rewrite argv as one process title. Keep spaces inside profile paths.
      const args = chromeArguments(fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8'));
      return args.some(arg => arg === `--user-data-dir=${profile}`)
        && !args.some(arg => arg.startsWith('--type='))
        && (own === null || mountNs(pid) === own);
    } catch { return false; }
  });
}

function readLease(file: string): BrowserLease {
  try {
    const lease = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!lease || !(lease.holder === null || (typeof lease.holder === 'string' && lease.holder))
      || !Number.isFinite(lease.expires_at) || !Number.isInteger(lease.epoch) || lease.epoch < 0
      || !Array.isArray(lease.pending) || lease.pending.some((event: BrowserEvent) => !event || typeof event.id !== 'string'
        || !['hand_back', 'released', 'expired', 'browser_lost'].includes(event.reason)
        || !(event.task === null || typeof event.task === 'string') || !(event.waiting_since === null || typeof event.waiting_since === 'string'))
      || !(lease.human === null || (lease.human && typeof lease.human.login === 'string' && lease.human.login
        && Number.isInteger(lease.human.generation) && lease.human.generation > 0 && Number.isFinite(lease.human.since)
        && (lease.human.task === null || typeof lease.human.task === 'string')
        && (lease.human.waiting_since === null || typeof lease.human.waiting_since === 'string')
        && (lease.human.disconnected_at === null || Number.isFinite(lease.human.disconnected_at))))
      || (lease.pending_store !== undefined && (!lease.pending_store
        || typeof lease.pending_store.task !== 'string' || typeof lease.pending_store.name !== 'string'
        || typeof lease.pending_store.file !== 'string' || typeof lease.pending_store.placeholder !== 'string'
        || typeof lease.pending_store.handed_back !== 'boolean'))
      || !Array.isArray(lease.waiters)
      || lease.waiters.some((waiter: Waiter) => !waiter || typeof waiter.task !== 'string' || typeof waiter.waiting_on !== 'string')) {
      throw new Error('invalid_browser_lease');
    }
    if (lease.display !== undefined) {
      const { original, switching, ending } = lease.display ?? {};
      const bounds = original?.bounds;
      if (!lease.human || typeof switching !== 'boolean' || !Number.isInteger(original?.windowId)
        || !bounds || ![bounds.left, bounds.top, bounds.width, bounds.height].every(Number.isInteger)
        || bounds.width <= 0 || bounds.height <= 0
        || (ending !== undefined && (!switching || !['hand_back', 'released', 'expired', 'browser_lost'].includes(ending)))) {
        throw new Error('invalid_browser_lease');
      }
    }
    return lease;
  } catch (error: any) {
    if (error.code === 'ENOENT') return { holder: null, expires_at: 0, waiters: [], epoch: 0, human: null, pending: [] };
    throw error;
  }
}

/** Lock-free for the viewer's per-frame input path: lease writes are atomic renames. */
export function humanGeneration(dir: string): number | null {
  const lease = readLease(path.join(dir, 'state/browser-lease.json'));
  return lease.display?.switching ? null : lease.human?.generation ?? null;
}

/** The folder shares the lease; the lock covers only the short transaction. */
type LeaseAction = 'display' | 'teardown' | 'claim' | 'idle-claim' | 'release' | 'status' | 'renew' | 'inspect' | 'takeover' | 'hand-back' | 'human-release' | 'disconnect' | 'restart' | 'connect' | 'prepare-store' | 'clear-store';
interface LeaseOptions {
  display?: DisplayDriver; mode?: Mode;
  store?: Omit<PendingStore, 'task' | 'handed_back'>; epoch?: number;
  login?: string; admins?: string[]; generation?: number; chromeAlive?: () => boolean;
}
interface LeaseResult extends Partial<BrowserLease> { status: string }
export function browserLease(action: LeaseAction, task?: string, dir = hermitDir(), now = Date.now(), options: LeaseOptions = {}): LeaseResult {
  const file = path.join(dir, 'state/browser-lease.json');
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!acquireLockWithWait(lock, 2000)) throw new Error('browser_lock_unavailable');
  try {
    const lease = readLease(file);
    if (action === 'human-release' && !lease.human) return { status: 'nothing_held' };
    const save = () => writeFileAtomic(file, JSON.stringify(lease) + '\n', 0o600);
    const cursor = browserEventCursor(dir);
    const pending = lease.pending.filter(event => browserEventSequence(event.id) > cursor);
    if (pending.length !== lease.pending.length) { lease.pending = pending; save(); }
    let recovery = false;
    const alive = options.chromeAlive ?? (() => persistentChromeAlive(dir));
    const driver = () => options.display ?? displayDriver(dir);
    // Persist intent before either external operation. A dead lock owner leaves a repairable lease.
    const restore = (reason?: BrowserEvent['reason']) => {
      if (!lease.display) return;
      lease.display.switching = true;
      lease.display.ending = reason;
      save();
      try { driver().apply('phone', lease.display.original, !alive()); }
      catch { throw new Error('browser_restore_failed'); }
      delete lease.display;
      if (!reason) save();
    };
    const clearHuman = (reason: BrowserEvent['reason']) => {
      const human = lease.human!;
      restore(reason);
      lease.pending.push({ id: `${lease.epoch + 1}-${randomUUID()}`, reason, task: human.task, waiting_since: human.waiting_since });
      if (reason === 'hand_back' && lease.pending_store && human.task === lease.pending_store.task) {
        lease.pending_store.handed_back = true;
      }
      lease.human = null;
      lease.epoch++;
      if (lease.holder) lease.expires_at = now + BROWSER_IDLE_MS;
      save();
    };
    if (lease.display?.ending) clearHuman(lease.display.ending);
    else if (lease.display?.switching) restore();
    if (lease.human && action !== 'human-release' && !alive()) {
      clearHuman('browser_lost');
      recovery = true;
    } else if (lease.human && lease.human.disconnected_at !== null && now - lease.human.disconnected_at >= HUMAN_IDLE_MS) {
      clearHuman('expired');
    }
    if (action === 'teardown') {
      lease.holder = task ?? null;
      lease.expires_at = task ? now + BROWSER_IDLE_MS : 0;
      save();
      return { status: task ? 'claimed' : 'released', holder: lease.holder };
    }
    const claimExpired = action !== 'inspect' && !lease.human && !!lease.holder && lease.expires_at <= now;
    if (claimExpired) {
      // Viewer operations may expire a claim, but only the claim API wakes its queue.
      // Keep its task writes out of the viewer's read-only task path.
      lease.holder = null;
      lease.expires_at = 0;
      save();
    }
    if (action === 'display') {
      if (!lease.human || lease.human.generation !== options.generation || lease.human.login !== options.login) return { status: 'stale_generation' };
      if (options.mode === 'phone') restore();
      else if (options.mode === 'desktop' && !lease.display) {
        lease.display = { original: driver().capture(), switching: true };
        save();
        driver().apply('desktop', lease.display.original, false);
        lease.display.switching = false;
        save();
      }
      return { status: 'human', display: lease.display };
    }
    if (action === 'takeover') {
      if (!options.login) throw new Error('login_required');
      restore();
      // The idle close is about to end Chrome: control taken now would be lost with it.
      if (lease.holder === IDLE_CLOSE_HOLDER) return { status: 'closing' };
      // Only a sign-in wait counts: a confirmation wait on the same task must survive, and a stale
      // link falls through to the task holding the browser.
      const open = readTasks(dir).filter(record => record.status === 'open' && record.waiting_since && record.waiting_on === 'admin' && options.admins?.includes(record.waiting_label!));
      const waiting = open.find(record => record.id === task) ?? open.find(record => record.id === lease.holder);
      // The replaced wait still needs its wake: inherit it, or release it for a different task.
      if (waiting && lease.human?.task && lease.human.task !== waiting.id) clearHuman('released');
      lease.epoch++;
      if (lease.pending_store) lease.pending_store.handed_back = false;
      lease.human = { login: options.login, generation: lease.epoch, task: waiting ? waiting.id : lease.human?.task ?? null,
        waiting_since: waiting ? waiting.waiting_since : lease.human?.waiting_since ?? null, since: now, disconnected_at: null };
      save();
      return { status: 'human', human: lease.human, epoch: lease.epoch };
    }
    if (action === 'hand-back' || action === 'human-release') {
      if (!lease.human) return { status: 'nothing_held' };
      if (action === 'hand-back' && options.generation !== lease.human.generation) return { status: 'stale_generation' };
      clearHuman(action === 'hand-back' ? 'hand_back' : 'released');
      return { status: 'released' };
    }
    if (action === 'connect') {
      if (lease.human && options.generation === lease.human.generation && lease.human.disconnected_at !== null) {
        lease.human.disconnected_at = null;
        save();
      }
      return { status: 'human', human: lease.human, epoch: lease.epoch };
    }
    if (action === 'disconnect' || action === 'restart') {
      if (lease.human && lease.human.disconnected_at === null && (action === 'restart' || options.generation === lease.human.generation)) {
        lease.human.disconnected_at = now;
        save();
      }
      return { status: lease.human ? 'human' : 'available', human: lease.human, epoch: lease.epoch };
    }
    if (action === 'inspect') return { ...lease, status: recovery ? 'recovery' : lease.human ? 'human' : 'available' };
    const queue = (waitingOn: string) => {
      const waiter = lease.waiters.find(waiter => waiter.task === task);
      if (waiter) waiter.waiting_on = waitingOn;
      else lease.waiters.push({ task: task!, waiting_on: waitingOn });
      save();
    };
    if (lease.human) {
      if (action === 'claim' && task?.trim()) queue(lease.human.login);
      return { status: 'human', human: lease.human, epoch: lease.epoch };
    }
    if (!lease.holder && lease.waiters.length && (action === 'status' || claimExpired)) {
      // Recovers a waiter that blocked after the release meant to wake it.
      clearNextWaiter(dir, lease);
      save();
    }
    if (action === 'prepare-store' || action === 'clear-store') {
      if (!task || lease.holder !== task || lease.epoch !== options.epoch) return { status: 'stale_store' };
      if (action === 'prepare-store') {
        if (lease.pending_store || !options.store) return { status: 'store_pending' };
        lease.pending_store = { ...options.store, task, handed_back: false };
      } else {
        delete lease.pending_store;
      }
      save();
      return { status: 'updated' };
    }
    if (action === 'status') return lease.holder
      ? { status: 'claimed', holder: lease.holder, expires_at: lease.expires_at }
      : { status: 'available', released_at: lease.released_at };
    if (action === 'release') {
      if (task && lease.holder && lease.holder !== task) return { status: 'not_holder', holder: lease.holder };
      if (lease.holder) { clearNextWaiter(dir, lease); lease.released_at = now; }
      lease.holder = null;
      lease.expires_at = 0;
      save();
      return { status: 'released' };
    }
    if (action === 'claim' && !task?.trim()) throw new Error('task_required');
    if (action === 'idle-claim' && lease.holder) return { status: 'busy', holder: lease.holder };
    if (action === 'claim' && lease.holder && lease.holder !== task) {
      queue(lease.holder);
      return { status: 'busy', holder: lease.holder };
    }
    if (action === 'renew' && !lease.holder) return { status: 'unclaimed' };
    if (action === 'renew' && lease.holder !== task) return { status: 'not_holder', holder: lease.holder };
    if (action === 'idle-claim') lease.holder = IDLE_CLOSE_HOLDER;
    if (action === 'claim') {
      lease.holder = task!;
      lease.waiters = lease.waiters.filter(waiter => waiter.task !== task);
    }
    lease.expires_at = now + BROWSER_IDLE_MS;
    save();
    return { status: 'claimed', holder: lease.holder!, expires_at: lease.expires_at };
  } finally {
    releaseLock(lock);
  }
}

/** A holder that never releases has no other trigger for its idle expiry. */
export function sweepBrowserLease(dir: string): void {
  if (fs.existsSync(path.join(dir, 'state/browser-lease.json'))) browserLease('status', undefined, dir);
}

function clearNextWaiter(dir: string, lease: BrowserLease): void {
  if (!lease.waiters.length) return;
  const open = new Map(readTasks(dir).filter(record => record.status === 'open').map(record => [record.id, record]));
  // An open task not waiting yet stays queued: it may be between `busy` and its block.
  lease.waiters = lease.waiters.filter(waiter => open.has(waiter.task));
  // A waiter whose record now holds a question stays queued: only its answer ends that wait.
  const next = lease.waiters.find(waiter => open.get(waiter.task)!.waiting_label === waiter.waiting_on && pendingDecision(open.get(waiter.task)!) === null);
  if (!next) return;
  lease.waiters.splice(lease.waiters.indexOf(next), 1);
  mutateTask(dir, 'note', next.task, { 'clear-waiting': true }, '');
}
