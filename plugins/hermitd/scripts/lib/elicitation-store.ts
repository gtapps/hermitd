import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ElicitationContent } from './elicitation-form';
import { acquireLockWithWait, releaseLock } from './lockfile';
import { writeFileAtomic } from './md-write';

const TTL_MS = 10 * 60 * 1000;
export const ARMED_FILE = 'state/elicitation-armed.json';

export type PendingQuestion = { server: string } & (
  | { mode: 'form'; key: string; message: string; schema: unknown }
  | { mode: 'url'; host: string; delivered: boolean }
);
type Call = { server: string; tool: string; args_hash: string; boot_id: string; at: number; pending?: PendingQuestion };
type Answer = ElicitationContent | 'decline';
type Arm = { answer: Answer; expires_at: number };

function canonical(value: unknown): string {
  return JSON.stringify(value ?? null, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
      : item);
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export const elicitationKey = (call: Call, server: string, message: string, schema: unknown) =>
  hash(canonical([server, call.tool, call.args_hash, message, schema]));

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

export class ElicitationStore {
  private callsDir: string;

  constructor(dir: string, private bootId: string, private now = Date.now()) {
    this.callsDir = path.join(dir, 'state/elicitation');
  }

  private callPath(id: string): string {
    return path.join(this.callsDir, hash(id) + '.json');
  }

  private activeCall(file: string): Call | undefined {
    const call = readJson<Call>(file);
    if (call?.boot_id === this.bootId && call.at >= this.now - TTL_MS) return call;
    fs.rmSync(file, { force: true });
  }

  record(id: string, server: string, tool: string, args: unknown): void {
    fs.mkdirSync(this.callsDir, { recursive: true, mode: 0o700 });
    this.calls();
    const call: Call = { server, tool, args_hash: hash(canonical(args)), boot_id: this.bootId, at: this.now };
    writeFileAtomic(this.callPath(id), JSON.stringify(call), 0o600);
  }

  calls(): { file: string; call: Call }[] {
    if (!fs.existsSync(this.callsDir)) return [];
    return fs.readdirSync(this.callsDir).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).flatMap(name => {
      const file = path.join(this.callsDir, name);
      const call = this.activeCall(file);
      return call ? [{ file, call }] : [];
    });
  }

  pending(file: string, question: PendingQuestion): void {
    const call = this.activeCall(file);
    if (call) writeFileAtomic(file, JSON.stringify({ ...call, pending: question }), 0o600);
  }

  claimIdleNotice(server: string): boolean {
    fs.mkdirSync(this.callsDir, { recursive: true, mode: 0o700 });
    const file = path.join(this.callsDir, 'idle.json');
    const lock = file + '.lock';
    if (!acquireLockWithWait(lock, 2000)) throw new Error('elicitation_idle_locked');
    try {
      const current = readJson<{ boot_id: string; servers: string[] }>(file);
      const servers = current?.boot_id === this.bootId ? current.servers : [];
      if (servers.includes(server)) return false;
      writeFileAtomic(file, JSON.stringify({ boot_id: this.bootId, servers: [...servers, server] }), 0o600);
      return true;
    } finally {
      releaseLock(lock);
    }
  }

  finish(id: string): Call | undefined {
    const file = this.callPath(id);
    const call = this.activeCall(file);
    fs.rmSync(file, { force: true });
    return call;
  }
}

function updateArms(dir: string, now: number, mutate: (arms: Map<string, Arm>) => Answer | undefined): Answer | undefined {
  const file = path.join(dir, ARMED_FILE);
  const lock = file + '.lock';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!acquireLockWithWait(lock, 2000)) throw new Error('elicitation_arms_locked');
  try {
    const saved = readJson<Record<string, Arm>>(file) ?? {};
    const arms = new Map(Object.entries(saved).filter(([, arm]) => arm?.expires_at > now));
    const result = mutate(arms);
    if (result !== undefined || arms.size !== Object.keys(saved).length) {
      writeFileAtomic(file, JSON.stringify(Object.fromEntries(arms)), 0o600);
    }
    return result;
  } finally {
    releaseLock(lock);
  }
}

export function armAnswer(dir: string, key: string, answer: Answer, now = Date.now()): void {
  updateArms(dir, now, arms => {
    arms.set(key, { answer, expires_at: now + TTL_MS });
    return answer;
  });
}

export function consumeAnswer(dir: string, key: string, now = Date.now()): Answer | undefined {
  return updateArms(dir, now, arms => {
    const arm = arms.get(key);
    arms.delete(key);
    return arm?.answer;
  });
}
