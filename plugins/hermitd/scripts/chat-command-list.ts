import { parseArgs } from 'node:util';
import type { Sender } from './lib/access';
import { parentChat } from './lib/channel-chats';
import { getEnabledChannels } from './lib/channel-config';
import { chatCommandAccess, chatCommandEntry, enabledAddedCommands } from './lib/chat-commands';
import { failJson, printJson } from './lib/cli';
import { readSettledConfig } from './lib/config-read';
import { conversationKey } from './lib/conversation-key';
import { RESERVED_BANG_NAMES } from './lib/harness-command';
import { loadMessages, type MessageKey } from './lib/messages';

async function list() {
  const dir = process.argv[2];
  const { values: { plugin, user, chat, thread } } = parseArgs({
    args: process.argv.slice(3),
    options: { plugin: { type: 'string' }, user: { type: 'string' }, chat: { type: 'string' }, thread: { type: 'string' } },
  });
  if (!dir || !plugin || !user || !chat) throw new Error('missing_argument');
  const config = readSettledConfig(dir);
  const source = getEnabledChannels(config).find(key => key === plugin || config.channels[key].plugin === plugin);
  if (!source) return { status: 'none', reason: 'no_channel' };
  // The channel plugin names the person looking at its command menu; running a command is checked on the message itself.
  const sender: Sender = { source, conversation: conversationKey(source, chat, thread), chatId: chat, parent: await parentChat(dir, config, source, chat), user, verified: user, alone: true };
  const messages = loadMessages(dir, config.language);
  const names = [...RESERVED_BANG_NAMES, ...enabledAddedCommands(config).map(([name]) => name)];
  const commands = [];
  for (const name of names) {
    const key = name === 'checkup' ? 'doctor' : name;
    if (chatCommandAccess(config, key, sender).access !== 'run') continue;
    const description = chatCommandEntry(config, key)?.description
      ?? (RESERVED_BANG_NAMES.has(name) ? messages.t(`command_desc_${name}` as MessageKey) : name);
    commands.push({ name, description });
  }
  return { commands };
}

if (import.meta.main) {
  try { printJson(await list()); } catch (error) { failJson(error); }
}
