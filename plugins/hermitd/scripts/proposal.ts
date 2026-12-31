// Task-backed proposal entry, gates, metrics and routine installation.
import fs from 'node:fs';
import { readConfigRaw, readSettledConfig } from './lib/config-read';
import { homeChatKey } from './lib/home-chat';
import { conversationKey, isKey } from './lib/conversation-key';
import { ownedTarget } from './lib/home-chat';
import path from 'node:path';
import { emit, emitJson, exitError, readStdin } from './lib/cli';
import { pinStateDirOrExit, readableMemoryDir } from './lib/cc-compat';
import { appendJsonlLine } from './lib/append-jsonl';
import { auditConfigChange } from './lib/config-audit';
import { writeFileAtomic } from './lib/md-write';
import { slugify } from './lib/prop-id';
import { utcISOStamp } from './lib/time';
import { heldIn } from './lib/decisions';
import { chatDecidable, mutateTask, readTaskInventory } from './lib/tasks';
import { run as runGate } from './lib/proposals/gate';
import { run as runMetrics } from './lib/proposals/metrics';
import { run as runEvent } from './lib/proposals/event';
import { migrate } from './lib/proposals/migrate';
import { run as runQualityGate } from './lib/proposals/quality-gate';
import { clip } from './lib/sanitize';

type Json = any;
type Verdict = Record<string, Json>;
function withWarnings(verdict: Verdict, warnings: string[]): Verdict {
  return warnings.length ? { ...verdict, warnings } : verdict;
}

const VALID_CATEGORIES = new Set(['improvement', 'routine', 'capability', 'constraint', 'bug']);

export function grabHeader(header: string, key: string): string | null {
  const m = new RegExp(`^${key}:[ \\t]*(.*)$`, 'm').exec(header);
  return m ? m[1].trim() : null;
}

// Returns [] for an absent/blank header, null to signal invalid JSON/shape.
export function parseStringArray(raw: string | null): string[] | null {
  if (raw == null || raw.trim() === '') return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every(x => typeof x === 'string')) return parsed;
  } catch { /* falls through to null below */ }
  return null;
}

// `Decided-In: home` or a `<source>:<chat>` key asks for the offer to be decided in that chat.
// Only a `Resume:` procedure listed in `tasks.chat_decided_proposals` qualifies, and only a home chat or
// one that gets the agent's questions decides: any other chat rebinds to the home chat. Otherwise the admin consents,
// with a warning naming why. So it does when nobody in the chat it belongs to may decide: no other chat is tried.
// Nobody asked for an `auto-detected` offer, so the chat it names is not the asker's: it belongs to the
// routine's own `chat` (`Routine: <id>`) when that chat may decide, else the home chat.
function decidingChat(stateDir: string, header: string, source: string, resume: string | null, warnings: string[]): string | null {
  let raw = grabHeader(header, 'Decided-In');
  if (!raw) return null;
  const config = readSettledConfig(stateDir);
  const listed = config.tasks?.chat_decided_proposals;
  if (!resume || !Array.isArray(listed) || !listed.includes(resume)) { warnings.push('decided_in_not_listed'); return null; }
  const home = homeChatKey(config);
  if (source === 'auto-detected') {
    const bound = ownedTarget(config.routines, grabHeader(header, 'Routine') ?? undefined);
    const boundKey = bound && conversationKey(bound.id, bound.chat_id);
    const own = boundKey && chatDecidable(config, resume, boundKey) ? boundKey : home;
    if (own) {
      if ((raw === 'home' ? home : raw) !== own) warnings.push('decided_in_unasked');
      raw = own;
    }
  }
  if (raw !== 'home') {
    if (!isKey(raw)) { warnings.push('decided_in_invalid'); return null; }
    if (chatDecidable(config, resume, raw)) return raw;
    warnings.push('decided_in_rebound_home');
  }
  if (home && chatDecidable(config, resume, home)) return home;
  warnings.push('decided_in_no_home_chat');
  return null;
}

function chatDecider(stateDir: string, header: string, source: string, resume: string | null, warnings: string[]): string | null {
  const chat = decidingChat(stateDir, header, source, resume, warnings);
  if (chat === null || ['answer:proposals', 'answer:proposals-any'].some(right => heldIn(stateDir, chat, [right]))) return chat;
  warnings.push('decided_in_nobody_may');
  return null;
}

export function verbCreate(stateDir: string, stdin: string): Verdict {
  const sep = /^---[ \t]*$/m.exec(stdin);
  if (!sep) return { error: 'missing_separator' };
  const header = stdin.slice(0, sep.index);
  const body = stdin.slice(sep.index + sep[0].length).replace(/^\r?\n/, '');
  if (!body.trim()) return { error: 'empty_body' };
  const title = grabHeader(header, 'Title');
  if (!title) return { error: 'missing_title' };
  const source = grabHeader(header, 'Source') || 'manual';
  const category = grabHeader(header, 'Category') || 'improvement';
  if (!VALID_CATEGORIES.has(category)) return { error: `invalid_category:${[...VALID_CATEGORIES].join('|')}` };
  const tags = parseStringArray(grabHeader(header, 'Tags'));
  if (tags === null) return { error: 'invalid_tags' };
  if (parseStringArray(grabHeader(header, 'Related-Sessions')) === null) return { error: 'invalid_related_sessions' };
  if (!fs.existsSync(stateDir)) return { error: 'state_dir_not_found' };
  const selfEvalKey = grabHeader(header, 'Self-Eval-Key');
  const resume = grabHeader(header, 'Resume');
  const dedupeKey = grabHeader(header, 'Dedupe-Key');
  const warnings: string[] = [];
  const decidedIn = chatDecider(stateDir, header, source, resume, warnings);
  let receipt: { id: string; handle: string; created: boolean };
  try {
    receipt = mutateTask(stateDir, 'open', undefined, {
      requester: 'agent', title, done: title, kind: 'proposal',
      ...(decidedIn ? { conversation: decidedIn } : {}),
      'waiting-on': decidedIn ? 'chat' : 'admin',
      decision: JSON.stringify({ purpose: 'consent', authority: decidedIn ? 'chat' : 'admin', generation: 1, ...(resume ? { resume } : {}) }),
      'dedupe-key': selfEvalKey ? `self-eval:${selfEvalKey}` : dedupeKey || `proposal:${slugify(title)}`,
      source, category, tags: JSON.stringify(tags), 'body-stdin': true,
    }, body) as typeof receipt;
  } catch (error: any) { return { error: error.message }; }
  if (receipt.created) {
    try {
      const error = appendJsonlLine(path.join(stateDir, 'state', 'proposal-metrics.jsonl'), JSON.stringify({
        ts: utcISOStamp(), type: 'created', proposal_id: receipt.id, source, category, tags,
      }));
      if (error) warnings.push('metrics_append_failed');
    } catch { warnings.push('metrics_append_failed'); }
  }
  return withWarnings({ id: receipt.id, handle: receipt.handle, created: receipt.created, ...(grabHeader(header, 'Decided-In') ? { decided_in: decidedIn } : {}) }, warnings);
}

export function proposalDigest(root: string): Verdict {
  const inventory = readTaskInventory(root);
  const file = path.join(root, 'state', 'proposal-digest.json');
  if (!inventory.ok) {
    try { fs.rmSync(file, { force: true }); } catch { /* inventory failure stays explicit */ }
    return { error: 'inventory_read_failed' };
  }
  const records = inventory.records.filter(record => record.kind === 'proposal');
  const digest = { total: records.length, omitted: Math.max(0, records.length - 50),
    proposals: records.slice(-50).map(record => ({
      id: record.id, handle: record.handle, title: record.title, source: record.source, category: record.category,
      tags: record.tags, status: record.status, closed_by: record.closed_by, reason: record.closed_reason,
      summary: record.summary, proposal: clip(record.body, 1200),
    })),
  };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeFileAtomic(file, JSON.stringify(digest) + '\n');
  } catch { return { error: 'digest_write_failed' }; }
  return { root, memory_dir: readableMemoryDir(root) };
}

const ROUTINE_REQUIRED_FIELDS = ['id', 'schedule', 'skill', 'enabled'];

export function verbRoutine(stateDir: string, stdin: string): Verdict {
  let entry: Json;
  try { entry = JSON.parse(stdin); } catch { return { error: 'invalid_json' }; }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { error: 'invalid_json' };
  for (const field of ROUTINE_REQUIRED_FIELDS) {
    if (!(field in entry)) return { error: `missing_field:${field}` };
  }
  if (typeof entry.id !== 'string' || !entry.id) return { error: 'missing_field:id' };

  const configPath = path.join(stateDir, 'config.json');
  const config: Json = readConfigRaw(stateDir);
  if (!config) return { error: 'config_unreadable' };

  if (!Array.isArray(config.routines)) config.routines = [];
  const configBefore = structuredClone(config);
  const idx = config.routines.findIndex((r: Json) => r && r.id === entry.id);
  const verdict = idx >= 0 ? 'updated' : 'added';
  if (idx >= 0) config.routines[idx] = entry;
  else config.routines.push(entry);

  try {
    writeFileAtomic(configPath, JSON.stringify(config, null, 2) + '\n');
  } catch {
    return { error: 'config_write_failed' };
  }
  auditConfigChange(stateDir, configBefore, config, 'proposal');

  return { status: verdict, id: entry.id };
}


async function main(): Promise<void> {
  const [verb, dirArg, ...args] = process.argv.slice(2);
  if (verb === 'metrics') {
    const tail = process.argv.slice(3);
    const positional = tail.find(arg => !arg.startsWith('--'));
    if (positional !== undefined) pinStateDirOrExit(positional);
    return runMetrics(tail);
  }
  if (!verb || !dirArg) exitError();
  const dir = pinStateDirOrExit(dirArg);
  switch (verb) {
    case 'migrate': return emitJson(migrate(dir));
    case 'create': return emitJson(verbCreate(dir, await readStdin()));
    case 'routine': return emitJson(verbRoutine(dir, await readStdin()));
    case 'gate': return runGate(dir, args);
    // Without a config this is not an agent's folder, and the digest would create state in it.
    case 'anchor': return emitJson(fs.existsSync(path.join(dir, 'config.json')) ? proposalDigest(dir) : { error: 'config_missing' });
    case 'event': {
      const error = runEvent(dir, args);
      if (error) emitJson(error); else emit('OK');
      return;
    }
    case 'quality-gate': return runQualityGate(dir, args);
    default: return emitJson({ error: 'unknown_verb' });
  }
}
if (import.meta.main) main().catch((error: any) => emitJson({ error: `unexpected:${error?.message ?? 'unknown'}` }));
