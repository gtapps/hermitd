// The names rights had before they were `area:action`. Only agents installed from `main` ever saved them. The upgrade
// rewrites them in the config (`renameRights`) and in open questions (`migrateApprovers`).

import { areaRights, isActionName } from './access';
import { isPlainObject } from './config-read';

type Json = any;

const same = (area: string, names: string): [string, string[]][] => names.split(' ').map(name => [name, [`${area}:${name}`]]);

export const RENAMED_RIGHTS: ReadonlyMap<string, readonly string[]> = new Map<string, string[]>([
  ...same('agent', 'pause stop resume snooze cancel doctor restart'), ['release', ['agent:release-browser']],
  ...same('session', 'clear compact model effort advisor context mcp reload-plugins'),
  ...same('chat', 'help mute unmute status scheduled'), ['chat_memory', ['chat:memory']],
  // Both rights keep the lab's list: members hold the second by default, so leaving it out would open what the lab had closed.
  ['chat_instructions', ['chat:instructions-any', 'chat:instructions']], ['chat_behavior', ['chat:listen-any', 'chat:listen']],
  ['work', ['work:ask']], ['steer', ['work:steer']], ['task_own', ['work:own-task']], ['task_chat', ['work:chat-task']], ['tool_confirm', ['work:permission-prompt']],
  ['decide', ['answer:questions']], ['offer_chat', ['answer:proposals']], ['offer_agent', ['answer:proposals-any']],
  ['routine', ['routine:manage']], ['routine_global', ['routine:manage-any']], ['watch', ['watch:manage']], ['watch_global', ['watch:manage-any']],
  ['admit', ['access:admit']], ['channel_access', ['access:allowed-users']], ['unpair', ['access:unpair']],
  ['enroll_chat', ['access:add-chat']], ['share_chat', ['access:share-history']], ['grants_manage', ['grants:manage']],
  ['settings_manage', ['settings:change', 'settings:instructions']], ['routes_manage', ['settings:routes']], ['learned_skill_manage', ['settings:learned-skills']],
  ['script_manage', ['code:scripts']], ['send_script_manage', ['code:send-script']], ['command_manage', ['code:commands']], ['mods_manage', ['code:mods']],
  ['agent_login', ['login:agent']], ['mcp_login', ['login:tools']],
  ['see_costs', ['detail:costs']], ['technical_detail', ['detail:technical']], ['status_detail', ['detail:status']], ['scheduled_detail', ['detail:scheduled']],
  ['recall_all', ['search:everything']],
  ['permission-mode', ['security:permission-mode']], ['agent_rules', ['security:permission-rules']],
  ['credentials_manage', ['security:credentials']], ['isolation_manage', ['security:isolation']],
]);

/** The name a right saved in an open question has now. One that became two stands for its first there. */
export const currentRight = (name: string): string => RENAMED_RIGHTS.get(name)?.[0] ?? name;

/**
 * Renames the rights in `grants` and `chat_grants`, in place. A new name that is already there keeps its own list.
 * `unknown` are names no right has: they stay, and do nothing, as before.
 */
export function renameRights(config: Json): { dropped: string[]; unknown: string[] } {
  const found = { dropped: [] as string[], unknown: [] as string[] };
  const rename = (rules: Json, at: string): Json => {
    if (!isPlainObject(rules)) return rules;
    const next: Json = {};
    for (const [name, list] of Object.entries(rules)) {
      const now = RENAMED_RIGHTS.get(name);
      if (!now) {
        next[name] = list;
        if (!isActionName(name) && !areaRights(name).length) found.unknown.push(`${at}.${name}`);
        continue;
      }
      const free = now.filter(right => !Object.hasOwn(rules, right));
      for (const right of free) next[right] = structuredClone(list);
      if (free.length < now.length) found.dropped.push(`${at}.${name}`);
    }
    return next;
  };
  if (config.grants !== undefined) config.grants = rename(config.grants, 'grants');
  if (isPlainObject(config.chat_grants)) for (const [chat, rules] of Object.entries(config.chat_grants)) config.chat_grants[chat] = rename(rules, `chat_grants.${chat}`);
  return found;
}
