// state/maintenance.json: what the scheduled cleanup (scripts/maintenance.ts) last did.
// Writer: maintenance.ts. Readers: weekly-review.ts (what was put away), the doctor's
// `maintenance` check, and the hold notice for a failed run.

import path from 'node:path';
import { readJson } from './cli';
import { isHold, pauseFor, readPauses } from './routines/failure-pause';
import { neverFires, ROUTINE_ID_RE, validateCronSchedule } from '../validate-config';

type Json = any;

export type MaintenanceStep = { status: 'ok' | 'failed'; error?: string; [count: string]: unknown };
/** A document put away and not yet announced by a notice; kept for the weekly report. */
export type TidiedDoc = { stem: string; audience: unknown; at: string };
export type MaintenanceState = {
  started_at: string;
  /** Null while a run is in progress, and after one that was cut off. */
  finished_at: string | null;
  steps: Record<string, MaintenanceStep>;
  tidied: TidiedDoc[];
};

export const maintenancePath = (hermitDir: string) => path.join(hermitDir, 'state', 'maintenance.json');

export function readMaintenance(hermitDir: string): MaintenanceState | null {
  const data = readJson(maintenancePath(hermitDir));
  if (!data || typeof data !== 'object' || typeof data.started_at !== 'string') return null;
  return {
    started_at: data.started_at,
    finished_at: typeof data.finished_at === 'string' ? data.finished_at : null,
    steps: data.steps && typeof data.steps === 'object' ? data.steps : {},
    tidied: Array.isArray(data.tidied) ? data.tidied.filter((doc: Json) => typeof doc?.stem === 'string' && typeof doc.at === 'string') : [],
  };
}

/** `<step> (<error>)` for each step the run could not finish. */
export function failedSteps(state: MaintenanceState): string[] {
  return Object.entries(state.steps).filter(([, step]) => step?.status === 'failed').map(([name, step]) => `${name} (${step.error})`);
}

/** Whether a routine runs the weekly report, whatever its id. */
export const isWeeklyReport = (routine: Json): boolean => typeof routine?.skill === 'string'
  && routine.skill.trim().split(/\s+/)[0].replace(/^\//, '') === 'hermitd:weekly-review';

/**
 * Whether the weekly report is on: an enabled routine the scheduler can fire runs it and
 * is not paused after failed runs. A hold set by its own precheck lifts by itself, so it
 * still counts as on.
 */
export function weeklyReportOn(hermitDir: string, routines: unknown): boolean {
  const pauses = readPauses(hermitDir);
  return Array.isArray(routines) && routines.some((routine: Json) => {
    if (routine?.enabled !== true || !ROUTINE_ID_RE.test(String(routine.id ?? '')) || !isWeeklyReport(routine)) return false;
    const schedule = String(routine.schedule ?? '');
    if (validateCronSchedule(schedule) || neverFires(schedule)) return false;
    const pause = pauseFor(pauses, routine);
    return !pause || isHold(pause);
  });
}
