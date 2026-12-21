// The heartbeat's own admin questions, opened with their decision in one locked write.
//   stop:    whether to stop a check whose end condition was met. Keyed by the checklist item key and
//            asked once: an earlier question, answered or not, means it is not asked again.
//   restore: whether to put back a quarantined checklist line. Keyed by the line hash; quarantine.ts
//            reads the record's consent decision on the next tick.
// Both stay unbound to a conversation, so their notice goes to the admin.

import { mutateTask, type TaskFlags } from '../tasks';
import { QUARANTINE_KEY } from './quarantine';

const STOP_KEY = 'heartbeat-stop:';
const KEYS = { stop: /^checklist:[a-z0-9]*-[0-9a-f]{8}$/, restore: /^[0-9a-f]{16}$/ };

export type QuestionKind = keyof typeof KEYS;
export const isQuestionKind = (kind: string | undefined): kind is QuestionKind => kind === 'stop' || kind === 'restore';

/** Throws on a malformed key or an empty title before the task lock is taken. */
export function openHeartbeatQuestion(dir: string, kind: QuestionKind, key: string, title: string): { id: string; created: boolean } | { status: 'skipped'; reason: string } {
  if (!KEYS[kind].test(key)) throw new Error('invalid_key');
  const decision = kind === 'stop'
    ? { purpose: 'input', authority: 'admin', generation: 1, resume: `/hermitd:heartbeat edit --remove ${key} --answer {answer}` }
    : { purpose: 'consent', authority: 'admin', generation: 1, resume: '/hermitd:heartbeat run' };
  const flags: TaskFlags = { requester: 'agent', title, done: 'Answer recorded', 'waiting-on': 'admin',
    'dedupe-key': (kind === 'stop' ? STOP_KEY : QUARANTINE_KEY) + key, decision: JSON.stringify(decision), ...(kind === 'stop' ? { once: true } : {}) };
  return mutateTask(dir, 'open', undefined, flags, '') as { id: string; created: boolean } | { status: 'skipped'; reason: string };
}
