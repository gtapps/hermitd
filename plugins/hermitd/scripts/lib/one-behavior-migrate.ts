// The one-time move from the `personal` and `team` agent types to the lab's own access settings. Only the upgrade runs
// it, as `settings-edit .hermit/config.json migrate one-behavior`. It gives nobody a right they did not have.

import fs from 'node:fs';
import path from 'node:path';
import { isConverted, isPerson } from './access';
import { isDict } from './channel-config';
import { channelStateDir } from './channel-token';
import { readJson } from './cli';
import { readConfigRaw } from './config-read';
import { isKey, parseKey } from './conversation-key';
import { writeFileAtomic } from './md-write';

type Json = any;

export const RECORD_FILE = 'state/one-behavior-upgrade.json';
const OLD_KEYS = ['approvals', 'approval_chat', 'unattended_prompts'];

export type OneBehaviorReport = {
  was: 'personal' | 'team';
  /** Who a `team` agent let answer a permission prompt, or null when everyone who may write to the agent could. */
  'work:permission-prompt': string[] | null;
  /** The agent refused every prompt, and still does through the lab's own settings file. */
  prompts_denied: boolean;
};

/** The people paired on the approval chat's channel. Without that chat or its list, nobody approved from chat. */
function pairedApprovers(config: Json, dir: string): string[] {
  if (!isKey(config.approval_chat)) return [];
  const { source } = parseKey(config.approval_chat);
  const entry = config.channels?.[source];
  if (!isDict(entry) || entry.enabled === false) return [];
  const paired = readJson(path.join(channelStateDir(dir, source, entry), 'access.json'))?.allowFrom;
  return Array.isArray(paired) ? [...new Set(paired.filter(id => typeof id === 'string').map(id => `${source}:${id}`).filter(isPerson))] : [];
}

/** Converts `config` in place and says what it had. Reads files only. */
export function convertAgentType(config: Json, dir: string): OneBehaviorReport {
  if (!isConverted(config)) throw new Error('access_not_converted');
  const team = config.approvals === 'team';
  const report: OneBehaviorReport = {
    was: team ? 'team' : 'personal',
    'work:permission-prompt': team ? pairedApprovers(config, dir) : null,
    prompts_denied: config.unattended_prompts === 'deny',
  };
  if (team) config.grants = { ...config.grants, 'work:permission-prompt': report['work:permission-prompt'] };
  for (const key of OLD_KEYS) delete config[key];
  return report;
}

/** Before the config changes: keep a refusal of every prompt in the lab's own settings file, and write what the agent had. */
export function prepareOneBehavior(dir: string): void {
  const config = readConfigRaw(dir);
  if (!config || !isConverted(config)) return;
  const report = convertAgentType(config, dir);
  if (report.prompts_denied) {
    const file = path.join(dir, 'claude-settings.json');
    const exists = fs.existsSync(file);
    const settings = exists ? readJson(file) : {};
    if (!isDict(settings) || (settings.permissions !== undefined && !isDict(settings.permissions))) throw new Error('claude_settings_invalid');
    if (settings.permissions?.denyInsteadOfPrompting !== true) {
      const next = { ...settings, permissions: { ...settings.permissions, denyInsteadOfPrompting: true } };
      writeFileAtomic(file, JSON.stringify(next, null, 2) + '\n', exists ? fs.statSync(file).mode & 0o777 : 0o600);
    }
  }
  const record = path.join(dir, RECORD_FILE);
  if (fs.existsSync(record)) return;
  fs.mkdirSync(path.dirname(record), { recursive: true });
  writeFileAtomic(record, JSON.stringify(report, null, 2) + '\n');
}
