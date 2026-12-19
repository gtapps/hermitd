import { parseArgs } from 'node:util';
import { getEnabledChannels } from './lib/channel-config';
import { chatCommandAccess, chatCommandEntry, enabledAddedCommands } from './lib/chat-commands';
import { failJson, printJson } from './lib/cli';
import { readSettledConfig } from './lib/config-read';
import { conversationKey } from './lib/conversation-key';
import { RESERVED_BANG_NAMES } from './lib/harness-command';
import { loadMessages, type MessageKey } from './lib/messages';

function list() {
  const dir = process.argv[2];
  const { values: { plugin, user, chat, thread } } = parseArgs({
    args: process.argv.slice(3),
    options: { plugin: { type: 'string' }, user: { type: 'string' }, chat: { type: 'string' }, thread: { type: 'string' } },
  });
  if (!dir || !plugin || !user || !chat) throw new Error('missing_argument');
  const config = readSettledConfig(dir);
  const source = getEnabledChannels(config).find(key => key === plugin || config.channels[key].plugin === plugin);
  if (!source) return { status: 'none', reason: 'no_channel' };
  const sender = { source, sourceKey: source, userId: user, chatId: chat, conversationKey: conversationKey(source, chat, thread) };
  const messages = loadMessages(dir, config.language);
  const names = [...RESERVED_BANG_NAMES, ...enabledAddedCommands(config).map(([name]) => name)];
  const commands = [];
  for (const name of names) {
    const key = name === 'checkup' ? 'doctor' : name;
    if (chatCommandAccess(config, key, sender) !== 'run') continue;
    const description = chatCommandEntry(config, key)?.description
      ?? (RESERVED_BANG_NAMES.has(name) ? messages.t(`command_desc_${name}` as MessageKey) : name);
    commands.push({ name, description });
  }
  return { commands };
}

if (import.meta.main) {
  try { printJson(list()); } catch (error) { failJson(error); }
}
