// The one notice a held routine sends (failure-pause.ts `kind: "held"`).
//
// Built from the catalog frame and the operator's own `hold_notes` entry for the
// code, never from what the precheck printed: gate output stays out of chats, the
// model and the ledger. A code with no note (including `other`) gets the generic
// line. The maintainer part names the routine, code and precheck for whoever
// fixes it. A script-pin code (gate.ts SCRIPT_HOLD_MESSAGES) has its own catalog line,
// since the operator's notes cannot know about it, and so does a failed cleanup.

import { loadMessages } from '../messages';
import { clip } from '../sanitize';
import { failedSteps, readMaintenance } from '../maintenance';
import { BUILTIN_MAINTENANCE, declaredHoldNote, HOLD_NOTE_MAX, MAINTENANCE_FAILED, SCRIPT_HOLD_MESSAGES } from './gate';

type Json = any;

export function composeHoldNotice(hermitDir: string, config: Json, routine: Json, code: string): { client: string; maintainer: string } {
  const m = loadMessages(hermitDir, config?.language);
  const precheck = String(routine.precheck).trim();
  const key = Object.hasOwn(SCRIPT_HOLD_MESSAGES, code) ? SCRIPT_HOLD_MESSAGES[code] : null;
  if (key) {
    return {
      client: m.t('routine_held', { routine: routine.id, why: m.t(key, { path: precheck }) }),
      maintainer: `Routine ${routine.id} held: its precheck ${precheck} changed and has no approved text to run (${code})`,
    };
  }
  if (code === MAINTENANCE_FAILED && precheck === BUILTIN_MAINTENANCE) {
    const state = readMaintenance(hermitDir);
    const failed = state ? failedSteps(state) : [];
    return {
      client: m.t('routine_held', { routine: routine.id, why: m.t('routine_held_maintenance') }),
      maintainer: `Routine ${routine.id}: ${failed.length ? `${failed.join(', ')} failed` : 'the run did not finish'}. Details in .hermit/state/maintenance.json`,
    };
  }
  const note = clip(declaredHoldNote(routine, code)?.trim() ?? '', HOLD_NOTE_MAX);
  return {
    client: m.t('routine_held', { routine: routine.id, why: note || m.t('routine_held_generic') }),
    maintainer: `Routine ${routine.id} held by its precheck ${precheck}: ${code}`,
  };
}
