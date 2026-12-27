import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pinStateDirOrExit } from './lib/cc-compat';
import { channelBotIdentity } from './lib/channel-auth';
import { accessPolicy, admitted, homeBlock, setHome, standingOf } from './lib/access';
import { isThreadChannelType, lookupChat } from './lib/channel-chats';
import { isDict } from './lib/channel-config';
import { channelStateDir } from './lib/channel-token';
import { auditConfigChange } from './lib/config-audit';
import { readConfigOrNull } from './lib/config-read';
import { persistConfig } from './lib/config-write';
import { writeFileAtomic } from './lib/md-write';
import { type AccessList, accessScript, channelPluginRoot, runAccessScript } from './lib/plugin-access';
import { failJson, printJson } from './lib/cli';

export const CODE_RE = /^[A-Za-z0-9]{6}$/;
// Dot segments cannot name an approval file or a Discord API path.
export const GROUP_ID_RE = /^(?!\.+$)[\w.~+@;=-]{1,128}$/;
// For an access script the plugin owns the ID format; a comma separates IDs here.
const SCRIPT_ID_RE = /^[^\s\p{C},]{1,256}$/u;

interface GroupEntry {
  requireMention: boolean;
  allowFrom: string[];
}

interface Access {
  dmPolicy?: string;
  allowFrom?: string[];
  pending?: Record<string, { senderId: string; chatId: string; expiresAt: number }>;
  groups?: Record<string, Partial<GroupEntry>>;
  mentionPatterns?: string[];
  ackReaction?: string;
  [key: string]: unknown;
}

export function mergeGroupEntry(access: Access, chatId: string, entry: GroupEntry): Access {
  return {
    ...access,
    groups: { ...access.groups, [chatId]: { ...entry, allowFrom: [...entry.allowFrom] } },
  };
}

function options(args: string[]) {
  const values = new Map<string, string>();
  let ackOff = false;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--ack-off' && !ackOff) {
      ackOff = true;
    } else if (['--mention', '--allow', '--shared', '--passive', '--nicknames'].includes(flag)
      && !values.has(flag) && args[i + 1] !== undefined) {
      values.set(flag, args[++i]);
    } else throw new Error('invalid_options');
  }
  for (const flag of ['--mention', '--shared', '--passive']) {
    if (!['yes', 'no'].includes(values.get(flag) ?? '')) throw new Error('invalid_options');
  }
  if (!values.has('--allow')) throw new Error('invalid_options');
  const allowFrom = values.get('--allow') === 'none' ? [] : values.get('--allow')!.split(',');
  if (allowFrom.some(id => !GROUP_ID_RE.test(id))) throw new Error('invalid_id');
  const requireMention = values.get('--mention') === 'yes';
  const shared = values.get('--shared') === 'yes';
  const passive = values.get('--passive') === 'yes';
  if (passive && (requireMention || allowFrom.length > 0)) throw new Error('passive_needs_open_group');
  let nicknames: string[] = [];
  if (values.has('--nicknames')) {
    try {
      nicknames = JSON.parse(values.get('--nicknames')!);
    } catch { throw new Error('invalid_options'); }
    if (!Array.isArray(nicknames) || nicknames.some(pat => typeof pat !== 'string')) throw new Error('invalid_options');
    try {
      for (const pat of nicknames) new RegExp(pat, 'i');
    } catch { throw new Error('invalid_regex'); }
  }
  return { entry: { requireMention, allowFrom }, shared, passive, nicknames, ackOff };
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

function isGroupEntry(group: Partial<GroupEntry>): boolean {
  return isDict(group)
    && (!Object.hasOwn(group, 'requireMention') || typeof group.requireMention === 'boolean')
    && (!Object.hasOwn(group, 'allowFrom') || isStringArray(group.allowFrom));
}

export function readAccess(file: string): Access {
  let access;
  try {
    access = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('no_access_file');
    if (error instanceof SyntaxError) throw new Error('access_format_unsupported');
    throw error;
  }
  if (!isDict(access)
    || !['dmPolicy', 'allowFrom', 'groups', 'pending'].some(key => Object.hasOwn(access, key))
    || (Object.hasOwn(access, 'dmPolicy') && typeof access.dmPolicy !== 'string')
    || (Object.hasOwn(access, 'allowFrom') && !isStringArray(access.allowFrom))
    || (Object.hasOwn(access, 'pending') && !isDict(access.pending))
    || (Object.hasOwn(access, 'groups') && (!isDict(access.groups)
      || !Object.values<Partial<GroupEntry>>(access.groups).every(isGroupEntry)))) {
    throw new Error('access_format_unsupported');
  }
  return access;
}

const PLUGIN_ACCESS_NOTE = "The channel's own plugin decides who reaches the agent, and hermitd cannot read its rules. "
  + "The agent's allowed_users can only narrow them. Do not say that someone can write until the plugin's rules let them in too. "
  + 'Find the step in the plugin guide and tell the requester what is left to do and where, including any restart.';

const ACCESS_SCRIPT_NOTE = "The channel's own plugin keeps the list of who may write, and the agent's allowed_users can only narrow it. "
  + 'Read the list with `channel-access <dir> show <channel> <chat>` and change it with `group-allow <channel> <chat> --add|--remove <ids>`. '
  + 'Do not say that someone can write until the list names them.';

/**
 * What to add to a result when hermitd cannot read the channel's access rules, or null when it can.
 * `connector` people are paired on the host by core's own `hermitd connector`, so it gets none.
 */
export function pluginAccessNote(dir: string, channel: string, entry: any): { reason: string; note: string; state_dir: string; guide?: string } | null {
  if (channel === 'connector') return null;
  const stateDir = path.resolve(channelStateDir(dir, channel, entry));
  if (accessScript(dir, channel, entry)) return { reason: 'plugin_access_script', note: ACCESS_SCRIPT_NOTE, state_dir: stateDir };
  try {
    readAccess(path.join(stateDir, 'access.json'));
    return null;
  } catch (error) {
    const message = (error as Error).message;
    const reason = ['no_access_file', 'access_format_unsupported'].includes(message) ? message : 'access_file_unreadable';
    const root = channelPluginRoot(dir, channel, entry);
    const guide = root && path.join(root, 'README.md');
    return { reason, note: PLUGIN_ACCESS_NOTE, state_dir: stateDir, ...(guide && fs.existsSync(guide) ? { guide } : {}) };
  }
}

function writeAccess(dir: string, channel: string, file: string, before: Access, after: Access): void {
  if (JSON.stringify(before) === JSON.stringify(after)) return;
  writeFileAtomic(file, JSON.stringify(after, null, 2) + '\n', 0o600);
  auditConfigChange(dir, before, after, 'channel-access', `${channel}/access.json`);
}

function persistGroupConfig(dir: string, mutate: Parameters<typeof persistConfig>[0]['mutate']): void {
  const result = persistConfig({ hermitDir: dir, mutate, actor: 'channel-access' });
  if (result.newErrors.length > 0) throw new Error('invalid_config');
  for (const warning of result.newWarnings) console.error(`Warning: ${warning}`);
}

/** The saved list, never repaired here: a chat dropped from a damaged one would start waking the agent. */
function passiveChats(entry: any): string[] {
  if (entry.passive_chats != null && !isStringArray(entry.passive_chats)) throw new Error('passive_chats_invalid');
  return entry.passive_chats ?? [];
}

/**
 * `group-listen`: does every message in a chat wake the agent, or only a mention? Who may write there and shared history
 * stay as they are. `file` is null when the channel's plugin decides what is delivered: only the passive list can change.
 */
function setListening(dir: string, config: any, channel: string, file: string | null, chat: string, on: boolean): void {
  const entry = config.channels[channel];
  const access = file === null ? null : readAccess(file);
  const group = access?.groups && Object.hasOwn(access.groups, chat) ? access.groups[chat] : undefined;
  if (access && !group) throw new Error('chat_not_enrolled');
  const passive = passiveChats(entry).includes(chat);
  const mentionOnly = group !== undefined && group.requireMention !== false;
  const changed = on === (passive || mentionOnly);
  const { userId, username } = channelBotIdentity(config, channel);
  // A passive chat is still recorded, so a later mention has its context. It needs a way to recognize the mention, on Discord the id.
  const record = !on && !group?.allowFrom?.length && !!(userId || (username && channel !== 'discord') || entry.attributes?.mentioned);
  if (changed && !on && !access && !record) throw new Error('no_bot_identity');
  const setMention = (requireMention: boolean) => {
    if (access) writeAccess(dir, channel, file!, access, { ...access, groups: { ...access.groups, [chat]: { ...group, requireMention } } });
  };
  if (!on && changed && !record) setMention(true);
  if (on ? passive : changed && record) {
    persistGroupConfig(dir, (current) => {
      const next = current?.channels?.[channel];
      if (!isDict(next)) throw new Error('no_channel_config');
      next.passive_chats = [...passiveChats(next).filter(id => id !== chat), ...(on ? [] : [chat])];
      return { after: current };
    });
  }
  if (on && mentionOnly) {
    try { setMention(false); } catch (error) {
      if (!passive) throw error;
      console.error('re-run the same command');
      throw new Error('partial_config_written');
    }
  }
  printJson({ changed, channel, chat_id: chat, listen: on ? 'on' : 'off', passive: !on && (passive || (changed && record)), ...(access ? {} : { plugin_decides_delivery: true }) });
}

function configuredIds(value: unknown): string[] {
  return isStringArray(value) ? value : [];
}

/** The chat a channel plugin lists: a Discord thread goes by its parent. */
async function enrolledChat(dir: string, config: any, channel: string, id: string): Promise<string> {
  if (channel !== 'discord' || !GROUP_ID_RE.test(id)) return id;
  const chat = await lookupChat(dir, config, id, false, false);
  return isThreadChannelType(chat) && chat?.parent_id && GROUP_ID_RE.test(chat.parent_id) ? chat.parent_id : id;
}

const isOperator = (config: any, source: string, id: string): boolean =>
  admitted(config, source, id) && standingOf(config, accessPolicy(config), { source, verified: id }).operator;

/** `show` and `group-allow` on a channel whose plugin keeps the list and ships a script for it. */
function scriptedAccess(dir: string, config: any, channel: string, script: { root: string; file: string }, verb: string, chat: string | undefined, args: string[]): void {
  if (!chat) throw new Error('chat_required');
  if (!SCRIPT_ID_RE.test(chat)) throw new Error('invalid_id');
  const entry = config.channels[channel];
  const run = (action: 'show' | 'add' | 'remove', ids: string[] = []) => runAccessScript(dir, channel, entry, script, action, chat, ids);
  const [option, list] = args;
  const adding = option === '--add';
  if (verb === 'show' ? args.length : args.length !== 2 || !(adding || option === '--remove')) throw new Error('invalid_options');
  const ids = verb === 'show' ? [] : [...new Set(list.split(','))];
  if (ids.some(id => !SCRIPT_ID_RE.test(id))) throw new Error('invalid_id');
  const before = run('show');
  if ('status' in before) {
    printJson(before);
    return;
  }
  const facts = ({ allowed, ...rest }: AccessList) => ({ allowFrom: allowed, ...rest });
  if (verb === 'show') {
    printJson({ channel, chat_id: chat, ...facts(before) });
    return;
  }
  // The agent checks its own list too, so a person missing there could not write.
  const unlisted = (channelConfig: any) => adding && Array.isArray(channelConfig?.allowed_users)
    ? ids.filter(id => !channelConfig.allowed_users.includes(id)) : [];
  if (adding) {
    if (Array.isArray(entry.allowed_users) && !entry.allowed_users.length) throw new Error('agent_list_empty');
  } else {
    if (ids.some(id => isOperator(config, channel, id))) throw new Error('named_admin');
    // Both lists have to let a person in, so the last one on both counts as the last sender too.
    const canWrite = Array.isArray(entry.allowed_users) ? before.allowed.filter(id => entry.allowed_users.includes(id)) : before.allowed;
    if ([before.allowed, canWrite].some(list => list.length && list.every(id => ids.includes(id)))) throw new Error('last_sender');
  }

  let after = before;
  const wanted = ids.filter(id => before.allowed.includes(id) !== adding);
  if (wanted.length) {
    const result = run(adding ? 'add' : 'remove', wanted);
    if ('status' in result) {
      printJson(result);
      return;
    }
    after = result;
    auditConfigChange(dir, { allowFrom: before.allowed }, { allowFrom: after.allowed }, 'channel-access', `${channel}/access_script`);
    if (ids.some(id => after.allowed.includes(id) !== adding)) throw new Error('access_not_applied');
  }
  const listed = unlisted(entry);
  if (listed.length) {
    try {
      persistGroupConfig(dir, (config) => {
        const nextChannel = config?.channels?.[channel];
        if (!isDict(nextChannel)) throw new Error('no_channel_config');
        const missing = unlisted(nextChannel);
        if (missing.length) nextChannel.allowed_users = [...nextChannel.allowed_users as string[], ...missing];
        return { after: config };
      });
    } catch {
      console.error('re-run the same command');
      throw new Error('partial_access_written');
    }
  }
  const added = [...new Set([...after.allowed.filter(id => !before.allowed.includes(id)), ...listed])];
  const removed = before.allowed.filter(id => !after.allowed.includes(id));
  if (!added.length && !removed.length) {
    printJson({ changed: false, allowFrom: after.allowed });
    return;
  }
  printJson({ changed: true, channel, chat_id: chat, added, removed, ...facts(after) });
}

async function main(): Promise<void> {
  const [argvDir, verb, channel, input, ...args] = process.argv.slice(2);
  let value = input;
  if (!argvDir || !verb) throw new Error('usage');
  const dir = pinStateDirOrExit(argvDir);
  const config = readConfigOrNull(dir);
  if (config === null) throw new Error('no_config');
  if (!isDict(config.channels) || !Object.hasOwn(config.channels, channel)
    || !isDict(config.channels[channel])) throw new Error('no_channel_config');
  const file = path.join(channelStateDir(dir, channel, config.channels?.[channel]), 'access.json');

  const homeFile = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'channels', channel, 'access.json');

  const script = ['show', 'group-allow'].includes(verb) && args[0] !== '--open' && accessScript(dir, channel, config.channels[channel]);
  if (script) {
    scriptedAccess(dir, config, channel, script, verb, value, args);
    return;
  }
  // Before any ID check: a plugin with its own access rules may use IDs this script refuses.
  if (['show', 'group-allow', 'group-remove', 'unpair'].includes(verb)) {
    const unmanaged = pluginAccessNote(dir, channel, config.channels[channel]);
    if (unmanaged) {
      const { reason, ...rest } = unmanaged;
      printJson({ error: reason, ...rest });
      process.exitCode = 1;
      return;
    }
  }

  if (verb === 'group-listen') {
    if (args.length !== 1 || !['on', 'off'].includes(args[0])) throw new Error('invalid_options');
    if (!value || !SCRIPT_ID_RE.test(value)) throw new Error('invalid_id');
    const managed = channel === 'connector' || pluginAccessNote(dir, channel, config.channels[channel]) === null;
    setListening(dir, config, channel, managed ? file : null, await enrolledChat(dir, config, channel, value), args[0] === 'on');
    return;
  }

  if (verb === 'pair') {
    if (!value || !CODE_RE.test(value) || args.length > 0) throw new Error('invalid_code');
    let source: 'state' | 'home' = 'state';
    let pairFile = file;
    let access: Access | undefined;
    for (const candidate of [file, homeFile]) {
      try { access = readAccess(candidate); } catch (error) {
        if (!(error instanceof Error) || error.message !== 'no_access_file') throw error;
        access = undefined;
      }
      if (access?.pending?.[value]) {
        pairFile = candidate;
        source = candidate === file ? 'state' : 'home';
        break;
      }
    }
    const pending = access?.pending?.[value];
    if (!access || !pending) throw new Error('code_unknown');
    if (pending.expiresAt < Date.now()) throw new Error('code_expired');
    if (!GROUP_ID_RE.test(pending.senderId) || !GROUP_ID_RE.test(pending.chatId)) throw new Error('invalid_id');
    const next = structuredClone(access);
    next.allowFrom = [...new Set([...(access.allowFrom ?? []), pending.senderId])];
    delete next.pending![value];
    writeAccess(dir, channel, pairFile, access, next);
    const approve = (accessFile: string) => {
      const approved = path.join(path.dirname(accessFile), 'approved');
      fs.mkdirSync(approved, { recursive: true });
      writeFileAtomic(path.join(approved, pending.senderId), pending.chatId, 0o600);
    };
    approve(pairFile);
    let label: string = source;
    // A home code with an existing state file: the hermit reads the state file, and
    // channel-setup only moves the home file when the state file is absent.
    if (source === 'home' && fs.existsSync(file)) {
      const stateAccess = readAccess(file);
      const stateNext = structuredClone(stateAccess);
      stateNext.allowFrom = [...new Set([...(stateAccess.allowFrom ?? []), pending.senderId])];
      writeAccess(dir, channel, file, stateAccess, stateNext);
      approve(file);
      label = 'home+state';
    }
    // Plugins issue codes only in DMs, so this is the operator's own chat. Seeding
    // the home here lets unattended sends reach it before the first inbound message.
    const channelConfig = config.channels?.[channel];
    let home = 'kept';
    if (channelConfig && homeBlock(config, channel, pending.chatId) === null) {
      // The code is already consumed, so a failed seed must not fail the pairing.
      try {
        let changed = false;
        const result = persistConfig({
          hermitDir: dir, actor: 'channel-access',
          mutate(config) {
            if (!config?.channels?.[channel] || setHome(config, channel, pending.chatId) !== null) return null;
            changed = true;
            return { after: config };
          },
        });
        if (result.newErrors.length > 0) throw new Error('invalid_config');
        for (const warning of result.newWarnings) console.error(`Warning: ${warning}`);
        if (changed) home = 'set';
      } catch (error) {
        console.error(`Warning: home chat not set: ${(error as Error).message}`);
        home = 'failed';
      }
    }
    try {
      const marker = path.join(dir, 'state', 'first-chat-pending.json');
      // Never create or recreate a marker consumed by a concurrent first chat.
      const fd = fs.openSync(marker, 'r+');
      try {
        const evidence = JSON.parse(fs.readFileSync(fd, 'utf8'));
        if (Array.isArray(evidence.private_chats)) {
          evidence.private_chats.push({ channel, chat_id: pending.chatId, sender_id: pending.senderId });
          const text = JSON.stringify(evidence) + '\n';
          fs.writeSync(fd, text, 0, 'utf8');
          fs.ftruncateSync(fd, Buffer.byteLength(text));
        }
      } finally { fs.closeSync(fd); }
    } catch { /* Pairing succeeds even without readable first-chat evidence. */ }
    printJson({ channel, sender_id: pending.senderId, file: label, home });
    return;
  }

  if (verb === 'policy') {
    if (!['pairing', 'allowlist', 'disabled'].includes(value) || args.length > 0) throw new Error('invalid_policy');
    let policyFile = file;
    let access: Access;
    try { access = readAccess(policyFile); } catch (error) {
      if (!(error instanceof Error) || error.message !== 'no_access_file') throw error;
      policyFile = homeFile;
      access = readAccess(policyFile);
    }
    writeAccess(dir, channel, policyFile, access, { ...access, dmPolicy: value });
    printJson({ channel, policy: value });
    return;
  }

  if (verb === 'ensure-defaults') {
    if (value !== undefined) throw new Error('invalid_options');
    const access = readAccess(file);
    const kept = Object.hasOwn(access, 'ackReaction');
    if (!kept) writeAccess(dir, channel, file, access, { ...access, ackReaction: '👀' });
    printJson({ ack: kept ? 'kept' : 'set' });
    return;
  }

  if (verb === 'unpair') {
    if (!value || !GROUP_ID_RE.test(value)) throw new Error('invalid_id');
    if (args.length) throw new Error('invalid_options');
    const access = readAccess(file);
    const previous = access.allowFrom ?? [];
    const allowFrom = previous.filter(id => id !== value);
    let markerRemoved = false;
    try {
      fs.unlinkSync(path.join(path.dirname(file), 'approved', value));
      markerRemoved = true;
      auditConfigChange(dir, { approved: { [value]: true } }, { approved: {} },
        'channel-access', `${channel}/access.json`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (allowFrom.length === previous.length && !markerRemoved) {
      printJson({ changed: false });
      return;
    }
    if (allowFrom.length !== previous.length) writeAccess(dir, channel, file, access, { ...access, allowFrom });
    const warnings = [];
    if (previous.length && !allowFrom.length) warnings.push('last_approver');
    if (isOperator(config, channel, value)) warnings.push('primary_operator');
    printJson({ changed: true, channel, sender_id: value, warnings });
    return;
  }

  if (!['show', 'group-allow', 'group-remove', 'group-add'].includes(verb)) throw new Error('unknown_verb');
  if ((verb !== 'show' || value !== undefined) && (!value || !GROUP_ID_RE.test(value))) throw new Error('invalid_id');
  if (value) value = await enrolledChat(dir, config, channel, value);
  if (verb !== 'group-add') {
    const access = readAccess(file);
    const channelConfig = config.channels[channel];
    const passiveChats = configuredIds(channelConfig.passive_chats);
    const sharedChats = configuredIds(channelConfig.shared_chats);
    const summary = () => ({ channel, approvers: access.allowFrom ?? [], chats: Object.keys(access.groups ?? {}) });
    if ((verb === 'show' || verb === 'group-remove') && args.length) throw new Error('invalid_options');
    if (!value) {
      printJson(summary());
      return;
    }
    const groups = access.groups ?? {};
    const group = Object.hasOwn(groups, value) ? groups[value] : undefined;
    const passive = passiveChats.includes(value);
    const shared = sharedChats.includes(value);
    if (verb === 'group-remove') {
      // A repeat after a partial write can finish removing the config references.
      if (!group && !passive && !shared) throw new Error('chat_not_enrolled');
      if (group) {
        const nextGroups = { ...groups };
        delete nextGroups[value];
        writeAccess(dir, channel, file, access, { ...access, groups: nextGroups });
      }
      if (passive || shared) {
        try {
          persistGroupConfig(dir, (config) => {
            if (config == null) throw new Error('no_config');
            const nextChannel = config.channels?.[channel];
            if (!isDict(nextChannel)) throw new Error('no_channel_config');
            for (const key of ['passive_chats', 'shared_chats']) {
              if (Array.isArray(nextChannel[key])) nextChannel[key] = nextChannel[key].filter((id: unknown) => id !== value);
            }
            return { after: config };
          });
        } catch {
          console.error('re-run the same command');
          throw new Error('partial_access_written');
        }
      }
      printJson({ changed: true, channel, chat_id: value });
      return;
    }
    if (!group) throw new Error('chat_not_enrolled');
    const previous = group.allowFrom ?? [];
    if (verb === 'show') {
      printJson({
        ...summary(), chat_id: value, requireMention: group.requireMention ?? true,
        allowFrom: previous.length ? previous : 'anyone', passive, shared,
      });
      return;
    }
    const [option, ids] = args;
    let allowFrom: string[];
    if (option === '--open' && args.length === 1) {
      allowFrom = [];
    } else if ((option === '--add' || option === '--remove') && args.length === 2) {
      const requested = ids.split(',');
      if (requested.some(id => !GROUP_ID_RE.test(id))) throw new Error('invalid_id');
      if (option === '--add') {
        if (passive) throw new Error('passive_chat');
        if (!previous.length) throw new Error('chat_open');
        allowFrom = [...previous, ...new Set(requested.filter(id => !previous.includes(id)))];
      } else {
        allowFrom = previous.filter(id => !requested.includes(id));
        if (previous.length && !allowFrom.length) throw new Error('last_sender');
      }
    } else throw new Error('invalid_options');
    if (allowFrom.length === previous.length) {
      printJson({ changed: false });
      return;
    }
    writeAccess(dir, channel, file, access, {
      ...access, groups: { ...groups, [value]: { ...group, allowFrom } },
    });
    printJson({ changed: true, channel, chat_id: value, allowFrom: allowFrom.length ? allowFrom : 'anyone' });
    return;
  }

  if (!value) throw new Error('invalid_id');
  const { entry, shared, passive, nicknames, ackOff } = options(args);
  if (readAccess(file).dmPolicy === 'disabled') throw new Error('policy_disabled');
  const chatId = value;
  persistGroupConfig(dir, (config) => {
    if (config == null) throw new Error('no_config');
    const channelConfig = config.channels?.[channel];
    if (!channelConfig) throw new Error('no_channel_config');
    for (const [key, include] of [['passive_chats', passive], ['shared_chats', shared]] as const) {
      const ids: string[] = channelConfig[key] ?? [];
      channelConfig[key] = include ? [...new Set([...ids, chatId])] : ids.filter(id => id !== chatId);
    }
    return { after: config };
  });
  let next: Access;
  try {
    const access = readAccess(file);
    next = mergeGroupEntry(access, value, entry);
    if (nicknames.length > 0) next.mentionPatterns = [...new Set([...(access.mentionPatterns ?? []), ...nicknames])];
    if (ackOff) next.ackReaction = '';
    writeAccess(dir, channel, file, access, next);
  } catch {
    console.error('re-run the same command');
    throw new Error('partial_config_written');
  }
  printJson({
    channel, chat_id: value, mention: entry.requireMention, allow: entry.allowFrom.length || 'anyone',
    shared, passive, patterns: next.mentionPatterns?.length ?? 0, ack: ackOff ? 'off' : 'kept',
  });
}

if (import.meta.main) {
  await main().catch(failJson);
}
