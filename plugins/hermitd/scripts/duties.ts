import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pinStateDirOrExit } from './lib/cc-compat';
import { exitError, printJson } from './lib/cli';
import { dutyRows } from './lib/duty-summary';
import { deriveDuties, openHeartbeatDuty, openWatchDuty, recordWatchDuty, reportTaskError, type TaskFlags } from './lib/tasks';

// `open` and `ask` take only these flags, each once; there is no way to pass a decision, a requester or a dedupe key.
const WATCH_FLAGS = ['event', 'title', 'done', 'next', 'due', 'status-line'];
const HEARTBEAT_FLAGS = ['title', 'done', 'next', 'status-line'];
const ASK_FLAGS = [...HEARTBEAT_FLAGS, 'yes', 'no'];
function openFlags(args: string[], accepted: string[]): TaskFlags {
  const flags: TaskFlags = {};
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i].slice(2);
    if (!args[i].startsWith('--') || !accepted.includes(name)) throw new Error(`invalid_flag:${args[i]} (accepts ${accepted.map(f => `--${f}`).join(' ')})`);
    if (name in flags) throw new Error('duplicate_flag');
    if (args[i + 1] === undefined) throw new Error(`missing_${name.replaceAll('-', '_')}`);
    flags[name] = args[i + 1];
  }
  return flags;
}

// The question's one notice goes through channel-send, which routes it to the admin and counts its delivery.
function sendQuestion(dir: string, id: string, client: string): unknown {
  const sent = spawnSync(process.execPath, [path.join(import.meta.dir, 'channel-send.ts'), dir, '--notice'], {
    input: JSON.stringify({ client, decision: { task: id, generation: 1 } }), encoding: 'utf8', timeout: 30000,
  });
  try { return JSON.parse((sent.stdout ?? '').trim().split('\n').pop()!); } catch { return { error: sent.error ? 'send_failed' : 'no_output' }; }
}

try {
  const [verb, dirArg, ...args] = process.argv.slice(2);
  if (!dirArg) exitError();
  const dir = pinStateDirOrExit(dirArg);
  if (verb === 'summary' && args.length === 0) printJson({ rows: dutyRows(dir) });
  else if (verb === 'list' && args.every(arg => arg === '--json')) console.log(JSON.stringify({ rows: deriveDuties(dir) }));
  else if (verb === 'record' && args.length === 4 && args[0] === 'watch' && args[2] === '--verdict' && args[1] && args[3].trim()) {
    recordWatchDuty(dir, args[1], args[3]);
    console.log(JSON.stringify({ id: args[1], last_verdict: args[3] }));
  } else if (verb === 'open' && args[0] === 'watch' && args[1] && !args[1].startsWith('--')) console.log(JSON.stringify(openWatchDuty(dir, args[1], openFlags(args.slice(2), WATCH_FLAGS))));
  else if (verb === 'open' && args[0] === 'heartbeat' && args[1] && !args[1].startsWith('--')) console.log(JSON.stringify(openHeartbeatDuty(dir, args[1], openFlags(args.slice(2), HEARTBEAT_FLAGS))));
  else if (verb === 'ask' && args[0] === 'heartbeat' && args[1] && !args[1].startsWith('--')) {
    const flags = openFlags(args.slice(2), ASK_FLAGS);
    const client = fs.readFileSync(0, 'utf8').trim();
    const result = openHeartbeatDuty(dir, args[1], flags, client);
    console.log(JSON.stringify('id' in result && result.created ? { ...result, notice: sendQuestion(dir, result.id, client) } : result));
  } else throw new Error('invalid_arguments');
} catch (error) { reportTaskError(error); }
