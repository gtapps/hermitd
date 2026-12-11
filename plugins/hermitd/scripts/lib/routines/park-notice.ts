// The one notice a parked routine sends (failure-pause.ts `kind: "parked"`).
//
// Built from the catalog frame and the operator's own `park_notes` entry for the
// code, never from what the precheck printed: gate output stays out of chats, the
// model and the ledger. A code with no note (including `other`) gets the generic
// line. The maintainer part names the routine, code and precheck for whoever
// fixes it.

import { loadMessages } from '../messages';
import { clip } from '../sanitize';
import { declaredParkNote, PARK_NOTE_MAX } from './gate';

type Json = any;

export function composeParkNotice(hermitDir: string, config: Json, routine: Json, code: string): { client: string; maintainer: string } {
  const m = loadMessages(hermitDir, config?.language);
  const note = clip(declaredParkNote(routine, code)?.trim() ?? '', PARK_NOTE_MAX);
  return {
    client: m.t('routine_parked', { routine: routine.id, why: note || m.t('routine_parked_generic') }),
    maintainer: `Routine ${routine.id} parked by its precheck ${String(routine.precheck).trim()}: ${code}`,
  };
}
