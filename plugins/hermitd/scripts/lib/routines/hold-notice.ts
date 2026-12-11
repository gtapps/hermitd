// The one notice a held routine sends (failure-pause.ts `kind: "held"`).
//
// Built from the catalog frame and the operator's own `hold_notes` entry for the
// code, never from what the precheck printed: gate output stays out of chats, the
// model and the ledger. A code with no note (including `other`) gets the generic
// line. The maintainer part names the routine, code and precheck for whoever
// fixes it.

import { loadMessages } from '../messages';
import { clip } from '../sanitize';
import { declaredHoldNote, HOLD_NOTE_MAX } from './gate';

type Json = any;

export function composeHoldNotice(hermitDir: string, config: Json, routine: Json, code: string): { client: string; maintainer: string } {
  const m = loadMessages(hermitDir, config?.language);
  const note = clip(declaredHoldNote(routine, code)?.trim() ?? '', HOLD_NOTE_MAX);
  return {
    client: m.t('routine_held', { routine: routine.id, why: note || m.t('routine_held_generic') }),
    maintainer: `Routine ${routine.id} held by its precheck ${String(routine.precheck).trim()}: ${code}`,
  };
}
