import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { validate } from '../validate-config';
import { INVALID_REMOTE } from './backup';
import { parseConfigJson } from './config-read';
import { accessMark } from './access';
import { withoutStaleCommandRules } from './chat-commands';
import { auditConfigChange } from './config-audit';
import { acquireLockWithWait, releaseLock } from './lockfile';
import { writeFileAtomic } from './md-write';

export function withConfigLock<T>(hermitDir: string, operation: () => T): T {
  const lock = path.join(hermitDir, 'config.json.lock');
  fs.mkdirSync(hermitDir, { recursive: true });
  if (!acquireLockWithWait(lock, 5000)) throw new Error('config_locked');
  try { return operation(); }
  finally { releaseLock(lock); }
}

/** `writesAccessMark` is only for hatch and the access migration: no other writer may touch that mark. */
export function persistConfig({ hermitDir, actor, mutate, allowEmpty = false, writesAccessMark = false }: {
  hermitDir: string;
  actor: string;
  mutate: (config: any, exists: boolean) => { after: any; actor?: string; priorErrors?: string[]; opened?: string } | null;
  allowEmpty?: boolean;
  writesAccessMark?: boolean;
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
      try { before = raw.trim() ? parseConfigJson(raw) : {}; }
      catch (error) { throw new Error(`config_json_invalid:${(error as Error).message}`); }
    }

    const mutation = mutate(structuredClone(before), raw !== undefined);
    if (!mutation) return { newErrors: [], keptErrors: [], newWarnings: [] };
    if (!writesAccessMark && !isDeepStrictEqual(accessMark(before), accessMark(mutation.after))) throw new Error('access_mark_protected');
    mutation.after = withoutStaleCommandRules(before, mutation.after, mutation.opened);
    const prior = before === undefined ? { errors: [], warnings: [] } : validate(before);
    const remoteChanged = before?.backup?.remote !== mutation.after?.backup?.remote;
    const acceptedErrors = (mutation.priorErrors ?? prior.errors).filter(error =>
      error !== INVALID_REMOTE || !remoteChanged);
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
