import path from 'node:path';
import { readJson } from './cli';
import { defaultConfigDir } from './setup-token';

export function isHelperBackgroundId(bgId: string): boolean {
  return /^[A-Za-z0-9-]+$/.test(bgId);
}

/** A helper's job state. A helper on another account keeps it in that account's config folder. */
export function readHelperJob(bgId: string, configDir = defaultConfigDir()) {
  if (!isHelperBackgroundId(bgId)) return null;
  return readJson(path.join(configDir, 'jobs', bgId, 'state.json'));
}
