import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { bridgeSessionId, isUdsSender, parseReport, readCloudBindings, reportKey } from '../cloud-bindings';
import { HELPER_OWNER, readTasks } from '../tasks';
import { ISOLATED_BUN } from '../isolated-bun';
import type { StageContext, StageResult } from './types';

const PREFIX = '<cross-session-message from="';
const END = '</cross-session-message>';
const INGEST = path.resolve(import.meta.dirname, '../../cloud-session.ts');

function spawnIngest(dir: string, from: string, text: string): void {
  // Give the detached child a regular stdin fd. A pipe write could still be
  // pending when the hook exits, cutting off the last part of a report.
  const spool = path.join(dir, 'state', '.helper-report-' + randomUUID());
  fs.writeFileSync(spool, text, { mode: 0o600, flag: 'wx' });
  try {
    const fd = fs.openSync(spool, 'r');
    try {
      fs.unlinkSync(spool);
      const child = spawn(process.execPath, [...ISOLATED_BUN, INGEST, 'ingest', dir, '--from', from], {
        cwd: path.dirname(dir), stdio: [fd, 'ignore', 'ignore'], detached: true,
      });
      child.on('error', () => {});
      child.unref();
    } finally {
      fs.closeSync(fd);
    }
  } finally {
    fs.rmSync(spool, { force: true });
  }
}

export function run(ctx: StageContext, dispatch = spawnIngest): StageResult | void {
  if (!ctx.prompt.startsWith(PREFIX)) return;
  const wrapper = /^<cross-session-message from="([^"\r\n]+)"(?: [^>\r\n]*)?>\r?\n/.exec(ctx.prompt);
  if (!wrapper) return;
  const from = wrapper[1];
  const sessionId = bridgeSessionId(from);
  if (!sessionId && !isUdsSender(from)) return;
  const wrapped = ctx.prompt.slice(wrapper[0].length);
  const trimmed = wrapped.trimEnd();
  const text = trimmed.endsWith(END) ? trimmed.slice(0, -END.length).replace(/\r?\n$/, '') : wrapped;
  const report = parseReport(text);
  if (!report || !['result', 'needs-input', 'note'].includes(report.kind)) return;

  if (!sessionId) {
    // A local peer's report for a task a helper owns. The ingest checks that the sender
    // is that helper, dedupes, and tells the sender when it refuses.
    let owned;
    try { owned = readTasks(ctx.dir).some(task => task.id === report.task && HELPER_OWNER.test(task.owner ?? '')); } catch { return; }
    if (!owned) return;
    try { dispatch(ctx.dir, from, text); } catch { /* The body stays out of the model. */ }
    return { block: 'Helper report intercepted' };
  }
  let entry;
  try {
    entry = readCloudBindings(ctx.dir).findLast(row => !row.transport && row.session_id === sessionId && row.task === report.task);
  } catch {
    return;
  }
  if (!entry) return;
  try {
    if (!entry.ingested.includes(reportKey(text))) dispatch(ctx.dir, from, text);
  } catch { /* The body stays out of the model after a binding match. */ }
  return { block: 'Cloud helper report intercepted' };
}
