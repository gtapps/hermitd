// UserPromptSubmit stage: after an operator `!cancel` ended a turn, tells the model on the
// next prompt not to pick the cancelled work back up. Claude Code reports an aborted tool
// call as "not refused, re-run it if still needed", which reads as an invitation to resume.

import fs from 'node:fs';
import path from 'node:path';
import type { StageContext, StageResult } from './types';

export const CANCELLED_FILE = 'cancelled.json';
// A note days later would describe work the model no longer has in view.
const MAX_AGE_MS = 24 * 3600 * 1000;

export function run(ctx: StageContext): StageResult | void {
  const file = path.join(ctx.dir, 'state', CANCELLED_FILE);
  let at: number;
  try {
    at = Date.parse(JSON.parse(fs.readFileSync(file, 'utf8'))?.at);
  } catch {
    return;
  }
  try { fs.unlinkSync(file); } catch { return; } // once only, even when the write below is lost
  if (!Number.isFinite(at) || Date.now() - at > MAX_AGE_MS) return;
  return { context: '[cancel] The operator cancelled the previous work with !cancel. Do not resume or re-run it unless this message asks for it.\n' };
}
