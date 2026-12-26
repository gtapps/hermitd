#!/usr/bin/env bun
// Remove one of the agent's own mods: `mod-remove <name>`.
//
// Uninstalls it from the scope mod-install used, drops it from the agent's mod marketplace,
// from `chat_commands` and from the pin store, and queues a plugin reload. The folder stays
// on disk, so putting the mod back is a `mod-install` of the same files.

import { chatCommands, withChatCommands } from './lib/chat-commands';
import fs from 'node:fs';
import path from 'node:path';

import { hermitDir as resolveHermitDir } from './lib/cc-compat';
import { exitError, isHelp, printJson, printUsage } from './lib/cli';
import { persistConfig } from './lib/config-write';
import { marketplaceFile, MOD_NAME, modKey, readMarketplace } from './lib/mod-bundle';
import { writeFileAtomic } from './lib/md-write';
import { updatePins } from './lib/script-pins';
import { claude, modScope, projectRoot, queueReload } from './mod-install';

type Json = any;

function main(argv: string[]) {
  if (argv.some(isHelp)) return printUsage(['mod-remove <name>   uninstall a mod and keep its folder']);
  const name = argv[0];
  if (typeof name !== 'string' || !MOD_NAME.test(name)) return exitError('invalid_name');
  const dir = resolveHermitDir();
  const root = projectRoot(dir);
  const market = readMarketplace(root);
  if (!market?.plugins.some(plugin => plugin?.name === name)) return exitError('unknown_mod');
  const id = `${name}@${market.name}`;

  const listed = claude(['plugin', 'list', '--json'], root);
  let list: Json[] = [];
  try { list = listed.ok ? JSON.parse(listed.stdout) : []; } catch { /* treated as not installed */ }
  const scope = modScope(Array.isArray(list) ? list : [], root);
  const installed = Array.isArray(list) && list.some(p => p?.id === id);
  if (installed) {
    const out = claude(['plugin', 'uninstall', id, '--scope', scope], root);
    if (!out.ok) return exitError(`uninstall_failed:${(out.stderr || out.stdout).trim().split('\n').at(-1)?.slice(0, 200) ?? ''}`);
  }

  market.plugins = market.plugins.filter(plugin => plugin?.name !== name);
  writeFileAtomic(marketplaceFile(root), JSON.stringify(market, null, 2) + '\n');
  // A mod command is listed by name only; an entry with a script is a script command, not this mod's.
  persistConfig({
    hermitDir: dir, actor: 'mod-remove',
    mutate: (config: Json) => {
      const entries = chatCommands(config);
      if (!Object.hasOwn(entries, name) || entries[name]?.script !== undefined) return null;
      const kept = { ...entries };
      delete kept[name];
      return { after: withChatCommands(config, kept) };
    },
  });
  updatePins(dir, pins => { delete pins[modKey(name)]; });
  const folder = path.join(root, modKey(name));
  return printJson({ status: 'removed', name, id, ...(installed ? {} : { note: 'was_not_installed' }), files_kept: fs.existsSync(folder), reload: queueReload(dir) });
}

if (import.meta.main) {
  try { main(process.argv.slice(2)); } catch (e) { exitError(`mod_remove_failed:${(e as Error)?.message ?? e}`); }
}
