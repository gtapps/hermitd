import { pinStateDirOrExit } from './lib/cc-compat';
import { exitError, printJson } from './lib/cli';
import { dutyRows } from './lib/duty-summary';
import { deriveDuties, openWatchDuty, recordWatchDuty, reportTaskError, type TaskFlags } from './lib/tasks';

// `open` takes only these flags, each once; there is no way to pass a decision or options.
const OPEN_FLAGS = ['event', 'title', 'done', 'next', 'due', 'status-line'];
function openFlags(args: string[]): TaskFlags {
  const flags: TaskFlags = {};
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i].slice(2);
    if (!args[i].startsWith('--') || !OPEN_FLAGS.includes(name)) throw new Error(`invalid_flag:${args[i]} (accepts ${OPEN_FLAGS.map(f => `--${f}`).join(' ')})`);
    if (name in flags) throw new Error('duplicate_flag');
    if (args[i + 1] === undefined) throw new Error(`missing_${name.replaceAll('-', '_')}`);
    flags[name] = args[i + 1];
  }
  return flags;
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
  } else if (verb === 'open' && args[0] === 'watch' && args[1] && !args[1].startsWith('--')) console.log(JSON.stringify(openWatchDuty(dir, args[1], openFlags(args.slice(2)))));
  else throw new Error('invalid_arguments');
} catch (error) { reportTaskError(error); }
