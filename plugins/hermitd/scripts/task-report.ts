import path from 'node:path';
import { pinStateDirOrExit } from './lib/cc-compat';
import { exitError, failJson } from './lib/cli';
import { readTaskReports } from './lib/task-report';

// `--ids <id,...>` reads the cited records in any state, open ones included, in the order given;
// an id with no record is listed under `missing`.
try {
  const [dirArg, ...args] = process.argv.slice(2);
  if (!dirArg) exitError();
  let limit: number | undefined;
  let recent = false;
  let ids: string[] | undefined;
  while (args.length) {
    const arg = args.shift();
    if (arg === '--recent') recent = true;
    else if (arg === '--limit') limit = Number(args.shift());
    else if (arg === '--ids') ids = [...new Set((args.shift() ?? '').split(',').map(id => id.trim()).filter(Boolean))];
    else throw new Error('invalid_arguments');
  }
  if (ids !== undefined && (!ids.length || recent || limit !== undefined)) throw new Error('invalid_arguments');
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) throw new Error('invalid_limit');
  const dir = pinStateDirOrExit(dirArg);
  const records = readTaskReports(dir);
  if (ids) {
    const byId = new Map(records.map(record => [path.basename(record.source_path, '.md'), record]));
    console.log(JSON.stringify({ rows: ids.filter(id => byId.has(id)).map(id => byId.get(id)), missing: ids.filter(id => !byId.has(id)) }));
  } else {
    const max = limit ?? 20;
    const rows = records
      .filter(record => !recent || record.outcome !== 'open')
      .sort((a, b) => (b.closed_at ?? b.opened_at).localeCompare(a.closed_at ?? a.opened_at));
    console.log(JSON.stringify({ rows: rows.slice(0, max), total: rows.length, omitted: Math.max(0, rows.length - max) }));
  }
} catch (error) { failJson(error); }
