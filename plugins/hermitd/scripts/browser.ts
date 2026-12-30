#!/usr/bin/env bun
import fs from 'node:fs';
import path from 'node:path';
import { browserLease, browserEventCursor, browserEventSequence, type BrowserEvent } from './lib/browser-lease';
import { browserDisplayStatus } from './browser-display';
import { hermitDir } from './lib/cc-compat';
import { acquireLockWithWait, releaseLock } from './lib/lockfile';
import { writeFileAtomic } from './lib/md-write';
import { sendTakeoverLink } from './lib/browser-link-send';
import { emitJson, failJson, isHelp, printUsage, readStdin } from './lib/cli';

/** Print before advancing: interrupted delivery may replay, but can never skip a wake. */
export async function deliverBrowserEvents(dir: string, emit: (event: BrowserEvent) => Promise<void> = async event => {
  await Bun.write(Bun.stdout, JSON.stringify(event) + '\n');
}): Promise<void> {
  if (!fs.existsSync(path.join(dir, 'state/browser-lease.json'))) return;
  const file = path.join(dir, 'state/browser-events.cursor.json');
  const lock = `${file}.lock`;
  if (!acquireLockWithWait(lock, 2000)) throw new Error('browser_cursor_lock_unavailable');
  try {
    let cursor = browserEventCursor(dir);
    const state = browserLease('inspect', undefined, dir);
    for (const event of state.pending ?? []) {
      const sequence = browserEventSequence(event.id);
      if (sequence <= cursor) continue;
      await emit(event);
      writeFileAtomic(file, JSON.stringify({ sequence }) + '\n', 0o600);
      cursor = sequence;
    }
  } finally { releaseLock(lock); }
}

async function events(): Promise<void> {
  let stopping = false;
  let wake: (() => void) | undefined;
  const stop = () => { stopping = true; wake?.(); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  try {
    while (!stopping) {
      try { await deliverBrowserEvents(hermitDir()); }
      catch (error) { console.error(error instanceof Error ? error.message : error); }
      if (!stopping) await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 2000);
        wake = () => { clearTimeout(timer); resolve(); };
      });
    }
  } finally {
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
  }
}

const USAGE = [
  'browser status   who holds the browser',
  'browser claim <task>   take the browser for a task',
  'browser release [<task>]',
  'browser human-release   hand back the browser a person took over',
  'browser link <task> [--here --chat <key> --user <id>]   send a take-over link; the message, with {link}, on stdin unless --here',
  'browser events   print hand-back events until stopped',
];

if (import.meta.main) {
  if (process.argv.slice(2).some(isHelp)) { printUsage(USAGE); process.exit(0); }
  const [action, task, ...extra] = process.argv.slice(2);
  try {
    if (action === 'events' && task === undefined) { await events(); }
    else if (action === 'link' && task && (!extra.length || (extra.length === 1 && extra[0] === '--here') || (extra.length === 5 && extra[0] === '--here' && extra[1] === '--chat' && extra[3] === '--user'))) {
      const here = extra.length > 0;
      emitJson(await sendTakeoverLink(hermitDir(), task, here ? '' : await readStdin(), { here, terminal: extra.length === 1, recipient: extra.length === 5 ? extra[2].split(':')[0] + ':' + extra[4] : undefined }));
    }
    else {
      if (!['claim', 'release', 'status', 'human-release', 'teardown'].includes(action) || extra.length || (['status', 'human-release'].includes(action) && task !== undefined)) {
        throw new Error('usage: browser claim <task> | release [task] | status | human-release | events | link <task> [--here --chat <key> --user <id>] < message');
      }
      const lease = browserLease(action as 'teardown' | 'claim' | 'release' | 'status' | 'human-release', task);
      emitJson(action === 'status' ? { ...lease, ...browserDisplayStatus() } : lease);
    }
  } catch (error) {
    failJson(error);
  }
}
