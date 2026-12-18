// Builder-defined doctor checks (`doctor.checks` in config.json).
//
// Each entry names a project script the doctor runs with no model in the loop. The script
// prints one line, `OK [detail]`, `WARN <detail>` or `FAIL <detail>`, and becomes the row
// `custom:<id>` in the doctor report. Only the reviewed text of a script runs
// (lib/script-pins.ts); a changed or unreviewed one is reported, never reviewed here, so a
// doctor run stays model-free and bounded.

import path from 'node:path';

import { operatorScriptEnv, resolveProjectScript, spawnScript } from './routines/gate';
import { clip } from './sanitize';
import { doctorChecks, pinKey, pinState, readPins } from './script-pins';

type Json = any;

export type CustomCheckRow = { id: string; status: 'ok' | 'warn' | 'fail'; detail: string; tier?: 'maintainer' };

export const CUSTOM_CHECK_PREFIX = 'custom:';
export const CUSTOM_CHECK_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const MAX_CUSTOM_CHECKS = 10;
export const MAX_CUSTOM_CHECK_TIMEOUT_S = 20;
const DEFAULT_TIMEOUT_S = 5;
const DETAIL_MAX = 200;
const VERDICT = /^(OK|WARN|FAIL)(?: (.*))?$/;

/** A usable `timeout_s`: whole seconds, 1 to MAX_CUSTOM_CHECK_TIMEOUT_S. */
export function validCheckTimeout(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= MAX_CUSTOM_CHECK_TIMEOUT_S;
}

/**
 * Run every configured check (at most MAX_CUSTOM_CHECKS) concurrently and return one row
 * each, in config order. An entry without a usable id is skipped: the `config` row
 * already reports it.
 */
export async function runCustomChecks(hermitDir: string, config: Json): Promise<CustomCheckRow[]> {
  // A repeated id would share one ledger key, so only its first entry runs.
  const seen = new Set<string>();
  const entries = doctorChecks(config).filter(e => typeof e.id === 'string' && CUSTOM_CHECK_ID.test(e.id)
    && !seen.has(e.id) && !!seen.add(e.id));
  const pins = readPins(hermitDir);
  const rows = await Promise.all(entries.slice(0, MAX_CUSTOM_CHECKS).map(e => runOne(hermitDir, e, pins)));
  if (entries.length > MAX_CUSTOM_CHECKS) {
    const skipped = entries.length - MAX_CUSTOM_CHECKS;
    rows.push({ id: 'custom-checks', status: 'warn', detail: `${skipped} doctor check(s) skipped: at most ${MAX_CUSTOM_CHECKS} run. Remove or merge entries in doctor.checks.` });
  }
  return rows;
}

async function runOne(hermitDir: string, entry: Json, pins: ReturnType<typeof readPins>): Promise<CustomCheckRow> {
  const row = (status: CustomCheckRow['status'], detail: string): CustomCheckRow => ({
    id: CUSTOM_CHECK_PREFIX + entry.id,
    status,
    detail,
    ...(entry.tier === 'maintainer' ? { tier: 'maintainer' as const } : {}),
  });
  try {
    const key = pinKey(hermitDir, entry.script);
    if (!key) return row('warn', 'check failed: outside-project');
    const { state } = pinState(hermitDir, key, pins);
    if (state === 'missing') {
      return row('warn', `script ${key} is missing. Save it with \`hermitd-run script-save check ${entry.id} --script-stdin\`.`);
    }
    if (state === 'unpinned') {
      return row('warn', `${key} was never saved for review, so it did not run. Save it with \`hermitd-run script-save check ${entry.id} --script-stdin\` or approve it as it is with \`hermitd-run script-save approve ${key}\`.`);
    }
    if (state !== 'pinned') {
      return row('warn', `${key} is not the reviewed text, so it did not run. Restore it with \`hermitd-run script-save restore ${key}\` or approve it with \`hermitd-run script-save approve ${key}\`.`);
    }
    const projectRoot = path.dirname(path.resolve(hermitDir));
    const resolved = resolveProjectScript(entry.script, projectRoot);
    if (resolved.kind === 'invalid') return row('warn', `check failed: ${resolved.detail}`);

    const timeoutS = validCheckTimeout(entry.timeout_s) ? entry.timeout_s : DEFAULT_TIMEOUT_S;
    const run = await spawnScript([resolved.abs], projectRoot, { ...operatorScriptEnv(hermitDir), DOCTOR_CHECK_ID: entry.id },
      timeoutS * 1000, path.join(path.resolve(hermitDir), 'state'), `doctor-${entry.id}`);
    const m = VERDICT.exec(run.firstLine);
    if (!run.ok && !(run.detail?.startsWith('exit:') && (m?.[1] === 'WARN' || m?.[1] === 'FAIL'))) {
      return row('warn', `check failed: ${run.detail}`);
    }
    if (!m) return row('warn', 'check failed: bad-output');
    // Only the script's own text is clipped; the rows above are core's wording.
    const status = m[1].toLowerCase() as CustomCheckRow['status'];
    const detail = m[2]?.trim() || status;
    return row(status, detail.length > DETAIL_MAX ? clip(detail, DETAIL_MAX - 1) + '…' : detail);
  } catch (e: any) {
    return row('warn', `check failed: ${e?.message ?? 'spawn'}`);
  }
}
