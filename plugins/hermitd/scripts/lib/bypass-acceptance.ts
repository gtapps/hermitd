// Bypass mode on a host needs one person's acceptance per agent. It is saved under Claude
// Code's own key, in the settings file that stays on this machine: backups leave the file
// out, so another machine asks again. The launch overlay passes the key on, so one answer
// also covers Claude Code's warning.
// https://code.claude.com/docs/en/settings-reference#skipdangerousmodepermissionprompt

import fs from 'node:fs';
import path from 'node:path';
import { readJson } from './cli';
import { writeFileAtomic } from './md-write';

export const BYPASS_KEY = 'skipDangerousModePermissionPrompt';

const settingsFile = (hermitDir: string) => path.join(hermitDir, 'claude-settings.json');

export function bypassAccepted(hermitDir: string): boolean {
  return readJson(settingsFile(hermitDir))?.[BYPASS_KEY] === true;
}

/** False when the file holds something other than a JSON object, which is left as it is. */
export function acceptBypass(hermitDir: string): boolean {
  const file = settingsFile(hermitDir);
  const exists = fs.existsSync(file);
  const settings = exists ? readJson(file) : {};
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return false;
  const mode = exists ? fs.statSync(file).mode & 0o777 : 0o600;
  writeFileAtomic(file, JSON.stringify({ ...settings, [BYPASS_KEY]: true }, null, 2) + '\n', mode);
  return true;
}
