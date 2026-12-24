// Access script for core's channel-access command, declared in .claude-plugin/hermit-meta.json:
// `show|add|remove <chat_id> [user_id...]`. Core decides who may ask for a change, then runs this
// file from the installed plugin with CHANNEL_STATE_DIR set and reads one JSON object from stdout
// (plugins/hermitd/docs/channel-plugins.md § Access script).

import fs from 'node:fs';
import path from 'node:path';
import { feederByPrefix, feederStatus, listHolder, loadConfig, readableList, stateDir } from './lib';

const refuse = (reason: string, detail: string) => ({ status: 'refused', reason, detail });

async function main([verb, chat, ...ids]: string[]) {
  if (!['show', 'add', 'remove'].includes(verb) || !chat || (verb !== 'show' && !ids.length)) throw new Error('usage');
  const dir = process.env.CHANNEL_STATE_DIR || stateDir();
  const config = loadConfig(dir);
  if (!config) throw new Error('not_configured');
  const feeder = feederByPrefix(config, chat);
  if (!feeder) return refuse('no_feeder', 'No connection of this relay serves that chat.');

  const status = await feederStatus(feeder);
  const detail = status.detail as any;
  // An ACP adapter from before `senders` still says its kind.
  if (detail?.senders === 'front_end' || detail?.kind === 'acp') {
    return refuse('front_end_decides', 'This front end does not say which person is writing, so the relay cannot let in or keep out one person. Who can write is decided in the front end itself.');
  }
  if (verb === 'add' && !status.reachable) {
    return refuse('feeder_unreachable', 'The connection to this front end is down, so the relay cannot tell whether it names its senders. Try again once it is back.');
  }

  const file = fs.realpathSync(path.join(dir, 'config.json'));
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const own = raw.feeders[config.feeders.indexOf(feeder)];
  if (![own, raw].every((o) => readableList(o.allowed_users))) throw new Error('config_invalid:allowed_users');
  const holder = listHolder(own, raw);
  const affected = holder === own ? [feeder] : config.feeders.filter((_, i) => listHolder(raw.feeders[i], raw) === raw);

  if (verb === 'remove' && affected.some((f) => f.nativePermissionUser && ids.includes(f.nativePermissionUser))) {
    return refuse('native_permission_user', "This person answers the agent's permission requests on this connection. The operator must first change native_permission_user in the relay config.json and restart the agent.");
  }
  if (verb !== 'show') {
    const before: string[] = holder.allowed_users ?? [];
    holder.allowed_users = verb === 'add' ? [...new Set([...before, ...ids])] : before.filter((id) => !ids.includes(id));
    // Renamed into place, so the running relay never reads half a file.
    const next = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(next, JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 });
    fs.chmodSync(next, fs.statSync(file).mode & 0o777);
    fs.renameSync(next, file);
  }
  return {
    allowed: [...feeder.allowedUsers],
    reach: affected.length > 1 ? 'connections' : 'connection',
    // A permission chat takes an answer from anyone on the list, unless the front end asks one named person.
    can_approve: config.permissionChats.some((id) => affected.some((f) => f === feederByPrefix(config, id) && !f.nativePermissionUser)),
    restart: false,
    note: 'The front end can keep its own access settings as well. Someone it does not let in cannot write, whatever this list says.',
  };
}

try {
  console.log(JSON.stringify(await main(process.argv.slice(2))));
} catch (e) {
  console.log(JSON.stringify({ error: String((e as Error)?.message ?? e) }));
  process.exit(1);
}
