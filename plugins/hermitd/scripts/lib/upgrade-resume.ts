import path from 'node:path';
import { enqueue } from './harness-mod';
import { requestRestart } from './request-restart';
import { readBootId } from './routines/registry';
import { readRuntimeJson } from './runtime';
import { appendEvent, current, readReceipt, runnerEnd, withLock } from './upgrade-attempt';

export function resumeUpgrade(dir: string, id: string, version: string) {
  return withLock(dir, 'resume', () => {
    const attempt = current(dir);
    const events = readReceipt(dir, id);
    if (attempt?.attempt_id !== id || attempt.stage !== 'evolve_started' || runnerEnd(events) !== 'partial') {
      return { status: 'skipped', reason: 'not_partial' };
    }
    const previous = events.find(event => event.event === 'resume_queued');
    if (previous) return { status: 'skipped', reason: 'already_queued', id: previous.queue_id };
    const target = attempt.targets.find(target => target.plugin === 'hermitd')?.to;
    const bootId = readBootId(dir);
    if (target !== version || (attempt.restart_requested_boot_id && attempt.restart_requested_boot_id !== bootId)) {
      return { status: 'skipped', reason: 'target_changed' };
    }
    const queued = enqueue(dir, {
      source: 'update', purpose: 'upgrade', expect_version: version,
      commands: [{ command: '/hermitd:hermit-evolve', arg: `unattended ${id}` }],
    });
    if (queued.status !== 'queued') return queued;
    appendEvent(dir, id, 'resume_queued', { queue_id: queued.id });
    const runtime = readRuntimeJson(path.join(dir, 'state'));
    if ((runtime?.runtime_mode === 'tmux' || runtime?.runtime_mode === 'docker') &&
        requestRestart(dir, 'requested', { boot: runtime.session_pid, expect: { hermitd: version } })) {
      appendEvent(dir, id, 'restart_requested', { boot_id: bootId, expected: { hermitd: version } });
    }
    return queued;
  }, { attemptId: id });
}
