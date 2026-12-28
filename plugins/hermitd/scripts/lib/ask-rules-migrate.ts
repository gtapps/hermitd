// The one-time removal of the ask rules hermitd once seeded, now that the settings gate checks who asks. Only the upgrade
// runs it, as `settings-edit .hermit/config.json migrate ask-rules`, after `migrate host-commands` read those rules.

import path from 'node:path';
import { coreScope } from '../resolve-siblings';
import { readJson } from './cli';
import { readConfigRaw } from './config-read';
import { pluginList } from './domain-hatch/resolve';
import { readTargetState, settingsFile } from './domain-hatch/target';
import { writeFileAtomic } from './md-write';

/**
 * Changes the settings file and adds `ask_rules` to `file`, the record of `migrate host-commands` that the upgrade note
 * reads, before `enroll_chats` and `approval_chats` leave the config. Does nothing once recorded.
 */
export function prepareAskRules(dir: string, file: string): void {
  const record = readJson(file);
  if (!record || record.earlier_opened) throw new Error('host_commands_not_migrated');
  if (record.ask_rules) return;
  const config = readConfigRaw(dir);
  if (!config) return;
  const root = path.dirname(dir);
  const stamped = readTargetState(dir, { core_scope: null, target: 'local' }).target;
  const settings = `.claude/${settingsFile(stamped ?? coreScope(pluginList(), root).target)}`;
  const apply = (...args: string[]) => {
    const { stdout, success } = Bun.spawnSync([process.execPath, path.join(import.meta.dir, '..', 'apply-settings.ts'), path.join(root, settings), ...args],
      { cwd: root, stdin: 'ignore', stderr: 'ignore' });
    let result: any;
    try { result = JSON.parse(stdout.toString()); } catch { /* reported below */ }
    if (!success || !result || result.error || result.status === 'refused') throw new Error(`ask_rules_failed:${result?.error ?? result?.reason ?? args[0]}`);
  };
  apply('ask-retire');
  // The lab had chosen to be asked before a chat is let in.
  const enrollRules = config.enroll_chats === 'prompt';
  if (enrollRules) apply('ask-add', 'Bash(*channel-access*group-add*)', 'Bash(*channel-access*group-allow*)');
  writeFileAtomic(file, JSON.stringify({
    ...record, ask_rules: { settings_file: settings, enroll_rules_added: enrollRules, approval_chats: config.approval_chats ?? null },
  }, null, 2) + '\n');
}
