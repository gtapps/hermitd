import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { validate } from '../validate-config';
import { ACCESS_RECORD, accessRecord, followPrimary, readAccessRecord } from './access';
import { withoutStaleCommandRules } from './chat-commands';
import { auditConfigChange } from './config-audit';
import { acquireLockWithWait, releaseLock } from './lockfile';
import { writeFileAtomic } from './md-write';

/**
 * A choice the lab makes ends the exception the upgrade kept for that setting, even when it picks what was already there:
 * a route for the agent's questions ends their hold, and a chat's rule written anew matches like any new one. `stated` names those writes.
 */
function withLabChoices(before: any, after: any, stated: string[] = []): any {
  const record = readAccessRecord(after);
  if (!record) return after;
  const said = (path: string) => stated.some(name => name === path || path.startsWith(`${name}.`));
  const chosen = (path: string, was: unknown, now: unknown) => now !== undefined && (said(path) || !isDeepStrictEqual(was, now));
  const next = { ...record,
    settings_hold: chosen('send.operator_question', before?.send?.operator_question, after.send?.operator_question) ? null : record.settings_hold,
    legacy_matches: record.legacy_matches.filter(({ chat, action }) =>
      !chosen(`chat_grants.${chat}.${action}`, before?.chat_grants?.[chat]?.[action], after.chat_grants?.[chat]?.[action])) };
  return isDeepStrictEqual(next, record) ? after : { ...after, chat_commands: { ...after.chat_commands, [ACCESS_RECORD]: next } };
}

export function withConfigLock<T>(hermitDir: string, operation: () => T): T {
  const lock = path.join(hermitDir, 'config.json.lock');
  fs.mkdirSync(hermitDir, { recursive: true });
  if (!acquireLockWithWait(lock, 5000)) throw new Error('config_locked');
  try { return operation(); }
  finally { releaseLock(lock); }
}

/** `writesAccessRecord` is only for hatch and the access migration: no other writer may touch that record. */
export function persistConfig({ hermitDir, actor, mutate, allowEmpty = false, writesAccessRecord = false }: {
  hermitDir: string;
  actor: string;
  mutate: (config: any, exists: boolean) => { after: any; actor?: string; priorErrors?: string[]; opened?: string; stated?: string[] } | null;
  allowEmpty?: boolean;
  writesAccessRecord?: boolean;
}): { newErrors: string[]; keptErrors: string[]; newWarnings: string[] } {
  return withConfigLock(hermitDir, () => {
    const file = path.join(hermitDir, 'config.json');
    let raw: string | undefined;
    try { raw = fs.readFileSync(file, 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    let before;
    if (raw !== undefined) {
      if (!raw.trim() && !allowEmpty) throw new Error(`config_empty:${file}`);
      try { before = raw.trim() ? JSON.parse(raw) : {}; }
      catch (error) { throw new Error(`config_json_invalid:${(error as Error).message}`); }
    }

    const mutation = mutate(structuredClone(before), raw !== undefined);
    if (!mutation) return { newErrors: [], keptErrors: [], newWarnings: [] };
    if (!writesAccessRecord && !isDeepStrictEqual(accessRecord(before), accessRecord(mutation.after))) throw new Error('access_record_protected');
    mutation.after = withoutStaleCommandRules(before, mutation.after, mutation.opened);
    if (!writesAccessRecord) mutation.after = withLabChoices(before, mutation.after, mutation.stated);
    mutation.after = followPrimary(before, mutation.after);
    const prior = before === undefined ? { errors: [], warnings: [] } : validate(before);
    const acceptedErrors = mutation.priorErrors ?? prior.errors;
    const report = validate(mutation.after);
    const result = {
      newErrors: report.errors.filter(e => !acceptedErrors.includes(e)),
      keptErrors: report.errors.filter(e => acceptedErrors.includes(e)),
      newWarnings: report.warnings.filter(w => !prior.warnings.includes(w)),
    };
    if (result.newErrors.length > 0) return result;
    writeFileAtomic(file, JSON.stringify(mutation.after, null, 2) + '\n');
    auditConfigChange(hermitDir, before, mutation.after, mutation.actor ?? actor);
    return result;
  });
}
