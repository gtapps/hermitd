#!/usr/bin/env bun
// maintenance.ts: scheduled cleanup of the agent's own records. Needs no model.
// Usage: bun maintenance.ts <hermit-state-dir> [--gate]
// Output: `{"status":"ok"|"failed","steps":{"<step>":{"status":"ok"|"failed","error"?,...counts}}}`.
//   --gate: the `hermitd:maintenance` routine precheck. Prints SKIP when every step worked,
//           HOLD when one failed, which sends one notice and retries at the next run.
//           SKIP too when cleanup is off or another run is cleaning.
//
// Each step runs even when an earlier one failed. The outcome is saved in
// state/maintenance.json as it goes, so a run that was cut off shows as unfinished.

import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pinStateDirOrExit } from './lib/cc-compat';
import { emitJson, exitError, emit } from './lib/cli';
import { readConfigRaw, settleConfig } from './lib/config-read';
import { prune } from './lib/channel-log';
import { archiveUnusedDocs, compactUsageLedger, type UnusedDoc } from './lib/usage-archive';
import { failedSteps, maintenancePath, readMaintenance, weeklyReportOn, type MaintenanceState } from './lib/maintenance';
import { acquireLock, releaseLock } from './lib/lockfile';
import { writeFileAtomic } from './lib/md-write';
import { resolveHermitNowMs } from './lib/time';
import { lint as knowledgeLint } from './knowledge-lint';
import { audienceVisible, briefVisibility } from './lib/channel-auth';
import { homeChatKey } from './lib/home-chat';
import { loadMessages } from './lib/messages';
import { noticeHasDirectPath, sendOperatorNotice } from './lib/channel-send';
import { BUILTIN_MAINTENANCE } from './lib/routines/gate';

type Json = any;

const TIDIED_KEEP_MS = 30 * 86400000;
const NAMES_SHOWN = 5;

const args = process.argv.slice(2);
if (!args[0] || args.length > 2 || (args.length === 2 && args[1] !== '--gate')) exitError('usage');
const hermitDir = pinStateDirOrExit(args[0]);
// An unreadable config must not clean up on default limits.
const raw = readConfigRaw(hermitDir);
if (!raw || typeof raw !== 'object') exitError('config_unreadable');
const config = settleConfig(raw);
// Read now, not when the scheduler listed its routines: cleanup turned off since then stays off.
const on = Array.isArray(config.routines)
  && config.routines.some((r: Json) => r?.enabled === true && String(r.precheck ?? '').trim() === BUILTIN_MAINTENANCE);
if (args[1] === '--gate' && !on) emit('SKIP');
// Two runs at once would overwrite each other's record of what was put away.
const lock = path.join(hermitDir, 'state', 'maintenance.lock');
if (!acquireLock(lock)) {
  if (args[1] === '--gate') emit('SKIP');
  exitError('already_running');
}
process.on('exit', () => releaseLock(lock));
const nowMs = resolveHermitNowMs();
const stamp = () => new Date(resolveHermitNowMs()).toISOString();

const state: MaintenanceState = {
  started_at: stamp(), finished_at: null, steps: {},
  tidied: (readMaintenance(hermitDir)?.tidied ?? []).filter(doc => nowMs - Date.parse(doc.at) < TIDIED_KEEP_MS),
};
const save = () => writeFileAtomic(maintenancePath(hermitDir), JSON.stringify(state, null, 2) + '\n');

/** Run one step; its error is recorded and never stops the next one. */
function step(name: string, run: () => Record<string, unknown> & { error?: string }): void {
  try {
    const { error, ...counts } = run();
    state.steps[name] = error ? { status: 'failed', error, ...counts } : { status: 'ok', ...counts };
  } catch (err) {
    state.steps[name] = { status: 'failed', error: (err instanceof Error ? err.message : String(err)).split('\n')[0].slice(0, 200) };
  }
  save();
}

function archiveScript(name: string): Json {
  const run = spawnSync(process.execPath, [path.join(import.meta.dir, name), hermitDir], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  if (run.status !== 0) throw new Error(`exit ${run.status ?? run.signal}`);
  return JSON.parse(run.stdout);
}

let moved: UnusedDoc[] = [];
save();

step('channel_log', () => {
  // As written: a value the settings check refuses would settle to the default and delete rows the operator kept.
  const written = raw.knowledge?.channel_log_retention_days;
  const days = written === undefined ? config.knowledge.channel_log_retention_days : written;
  if (!Number.isInteger(days) || days <= 0) return { deleted: 0, error: 'invalid channel_log_retention_days' };
  const result = prune(hermitDir, days);
  return { deleted: result.deleted, ...(result.ok ? {} : { error: result.error ?? 'prune failed' }) };
});
step('unused_documents', () => {
  // Nothing could tell the operator: the documents stay until a script can send the notice or the report is on.
  if (!weeklyReportOn(hermitDir, config.routines) && !noticeHasDirectPath(hermitDir, '')) return { archived: 0, waiting: 'no way to tell the operator' };
  const result = archiveUnusedDocs(hermitDir, config.knowledge, nowMs);
  moved = result.moved;
  state.tidied.push(...moved.map(doc => ({ stem: doc.stem, audience: doc.audience, at: state.started_at })));
  return { archived: moved.length, ...(result.failed ? { error: `${result.failed} could not be moved` } : {}) };
});
step('usage_ledger', () => ({ removed: compactUsageLedger(hermitDir, nowMs) }));
step('raw_files', () => {
  const { archived, purged, skipped } = archiveScript('archive-raw.ts');
  const failed = skipped.filter((row: Json) => /^(?:move|purge)_failed/.test(row.reason)).length;
  return { archived, purged, ...(failed ? { error: `${failed} could not be moved or deleted` } : {}) };
});
step('documents_per_type', () => {
  const { archived, failed } = archiveScript('archive-compiled.ts');
  return { archived, ...(failed ? { error: `${failed} could not be moved` } : {}) };
});
step('knowledge_check', () => ({ findings: knowledgeLint(hermitDir).findings.length }));

state.finished_at = stamp();
save();

// The weekly report lists what was put away. With no report on, say it here.
if (moved.length && !weeklyReportOn(hermitDir, config.routines)) {
  try {
    const { scope } = await briefVisibility(hermitDir, config, homeChatKey(config.channels), []);
    const m = loadMessages(hermitDir, config.language);
    const text = (docs: UnusedDoc[]) => m.t('documents_tidied', {
      count: docs.length,
      names: docs.slice(0, NAMES_SHOWN).map(doc => doc.stem).join(', ') + (docs.length > NAMES_SHOWN ? ` (+${docs.length - NAMES_SHOWN})` : ''),
    });
    const shown = moved.filter(doc => audienceVisible(scope, doc.audience));
    const hidden = moved.filter(doc => !shown.includes(doc));
    const result = await sendOperatorNotice(hermitDir, {
      ...(shown.length ? { client: text(shown) } : {}),
      // Names the home chat may not see go to the maintainer channel, else to the saved findings.
      ...(hidden.length ? { maintainer: { text: text(hidden), fallback: 'findings' as const } } : {}),
      timeoutMs: 8000,
    });
    // Told: a later report does not repeat them.
    if ((!result.client || result.client.ok) && (!result.maintainer || result.maintainer.ok)) {
      state.tidied = state.tidied.filter(doc => doc.at !== state.started_at);
      save();
    }
  } catch { /* the next weekly report still lists them */ }
}

const failed = failedSteps(state).length > 0;
if (args[1] === '--gate') emit(failed ? 'HOLD' : 'SKIP');
emitJson({ status: failed ? 'failed' : 'ok', steps: state.steps });
