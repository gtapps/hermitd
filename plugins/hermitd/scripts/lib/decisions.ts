// Pending decisions and their confirmed-delivery budget. Reads fail closed.
import fs from 'node:fs';
import path from 'node:path';
import { isAdminRoute } from './channel-auth';
import { threadParent } from './channel-chats';
import { readSettledConfig } from './config-read';
import { parseKey } from './conversation-key';
import { acquireLockWithWait, releaseLock } from './lockfile';
import { writeFileAtomic } from './md-write';
import { readTaskInventory, decodeDecision, type Task, type Decision } from './tasks';
export type PendingDecision = { task: Task; decision: Decision; delivered: number; attempted_at: string | null };
// A budget entry is a bare confirmed-delivery count, or that count with the last attempt stamp.
export type BudgetEntry = { delivered: number; attempted_at: string | null };
export const DECISION_ATTEMPT_INTERVAL_MS = 24 * 3600000;
const validCount = (count: unknown): count is number => Number.isInteger(count) && Number(count) >= 0 && Number(count) <= 2;
export function readDeliveryBudget(dir: string): Record<string, BudgetEntry> {
  let value: unknown;
  try { value = JSON.parse(fs.readFileSync(path.join(dir, 'state', 'decision-deliveries.json'), 'utf8')); }
  catch (error: any) { if (error.code === 'ENOENT') return {}; throw error; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_decision_budget');
  const out: Record<string, BudgetEntry> = {};
  for (const [key, entry] of Object.entries(value as Record<string, any>)) {
    if (validCount(entry)) { out[key] = { delivered: entry, attempted_at: null }; continue; }
    if (!entry || typeof entry !== 'object' || !validCount(entry.delivered) || (entry.attempted_at !== null && typeof entry.attempted_at !== 'string')) throw new Error('invalid_decision_budget');
    out[key] = { delivered: entry.delivered, attempted_at: entry.attempted_at };
  }
  return out;
}
/** A delivery attempt is due: budget unspent and no attempt in the last 24h. */
export function deliveryDue(row: PendingDecision, nowMs: number): boolean {
  if (row.delivered >= 2) return false;
  const last = row.attempted_at ? Date.parse(row.attempted_at) : NaN;
  return isNaN(last) || nowMs - last >= DECISION_ATTEMPT_INTERVAL_MS;
}
export function pendingDecisions(dir: string): { ok: true; records: PendingDecision[] } | { ok: false } {
  const inventory = readTaskInventory(dir);
  if (!inventory.ok) return { ok: false };
  try {
    const budget = readDeliveryBudget(dir);
    return { ok: true, records: inventory.records.filter(task => task.status === 'open' && task.waiting_on !== null && task.decision !== null).map(task => {
      const decision = decodeDecision(task.decision!);
      const entry = budget[`${task.id}:${decision.generation}`];
      return { task, decision, delivered: entry?.delivered ?? 0, attempted_at: entry?.attempted_at ?? null };
    }) };
  } catch { return { ok: false }; }
}

/** Stamp attempts on these decisions; `landed` also counts one delivery for each. */
export function recordDecisionAttempts(dir: string, keys: string[], nowMs: number, landed = false): boolean {
  const lock = path.join(dir, 'state', 'decision-deliveries.lock');
  try {
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    if (!acquireLockWithWait(lock, 2000)) return false;
  } catch { return false; }
  try {
    const budget = readDeliveryBudget(dir);
    for (const key of keys) budget[key] = { delivered: Math.min(2, (budget[key]?.delivered ?? 0) + Number(landed)), attempted_at: new Date(nowMs).toISOString() };
    writeFileAtomic(path.join(dir, 'state', 'decision-deliveries.json'), JSON.stringify(budget) + '\n');
    return true;
  } catch { return false; }
  finally { releaseLock(lock); }
}

/**
 * Count the pending question of record `id` as sent: the caller already put it in `chat` (its own chat when omitted)
 * through the reply tool. It counts only when `chat` is where the heartbeat would send it: an admin decision goes to the
 * home or maintainer chat, so one asked elsewhere stays due there. Best effort: an uncounted ask costs one repeat.
 */
export async function recordAsked(dir: string, id: string, chat: string | undefined, nowMs: number): Promise<boolean> {
  const pending = pendingDecisions(dir);
  const row = pending.ok ? pending.records.find(({ task }) => task.id === id) : undefined;
  if (!row) return false;
  const asked = chat ?? row.task.conversation;
  if (row.decision.authority !== 'admin') {
    if (asked !== row.task.conversation) return false;
  } else if (asked !== null) {
    const { source, chat: chatId } = parseKey(asked);
    const config = readSettledConfig(dir);
    if (!isAdminRoute(config, source, chatId)) {
      // A public thread belongs to its parent chat, as it does when the answer arrives there.
      const parent = await threadParent(dir, config, source, chatId);
      if (parent.status !== 'public' || !isAdminRoute(config, source, parent.parent)) return false;
    }
  }
  return recordDecisionAttempts(dir, [`${id}:${row.decision.generation}`], nowMs, true);
}
