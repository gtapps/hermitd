#!/usr/bin/env bun
// Save and pin the scripts the agent runs unattended (lib/script-pins.ts).
//
//   script-save gate <routine-id> --script-stdin      write and pin a routine's precheck script
//   script-save send <channel> --script-stdin         write and pin a channel's send_script
//   script-save command <name> [--chat <key>] --script-stdin
//                                                      write and pin a script chat command, adding its entry
//   script-save check <id> --script-stdin              write and pin a doctor check's script, or with the id
//                                                      `transcribe` the lab's transcription engine
//   script-save review-commit <path> --script-stdin   pin a reviewed file (the headless review only)
//   script-save restore <path>                        undo the last change, one step
//   script-save approve <path>                        pin the file as it is, unreviewed
//   script-save pin-existing [watches]                pin every configured script not pinned yet, or the watches alone
//   script-save review watch:<id>                     review a watch (the watch monitor only)
//   script-save review-guard                          PreToolUse hook of a watch's review: only its save runs
//
// The script text travels in the Bash call (a quoted heredoc) so the auto-mode classifier
// reviews it before it is saved. A watch goes by `watch:<id>`; its command is in config. `approve` and `pin-existing` skip that review, so the
// settings gate wants someone who may change scripts.

import { isConverted } from './lib/access';
import { chatCommandEntry, chatCommands, withChatCommands } from './lib/chat-commands';
import { pluginScriptPath } from './lib/channel-config';
import path from 'node:path';

import { hermitDir as resolveHermitDir } from './lib/cc-compat';
import { exitError, isHelp, printJson, printUsage, readStdinIfFlagged } from './lib/cli';
import { readSettledConfig } from './lib/config-read';
import { resolveGate } from './lib/routines/gate';
import { persistConfig } from './lib/config-write';
import { isKey } from './lib/conversation-key';
import { RESERVED_BANG_NAMES } from './lib/harness-command';
import { modNameOf } from './lib/mod-bundle';
import {
  adoptConfiguredScripts, clearTicket, commitPin, configuredScripts, doctorChecks, hashText, pinConfiguredScripts, pinKey, readScript, readTicket, restorePin, sameScript, watchEntries, writeScript, writeTicket, type PinKind,
} from './lib/script-pins';
import { isWatchKey, parseWatchText, watchKey } from './lib/watch-text';

type Json = any;

const dir = resolveHermitDir();
const root = path.dirname(path.resolve(dir));

function keyOf(configured: unknown): string {
  if (typeof configured === 'string' && isWatchKey(configured)) return configured;
  const key = typeof configured === 'string' && configured.trim() ? pinKey(dir, configured) : null;
  if (!key) exitError('path_outside_project');
  return key!;
}

/** Write the script from the call's heredoc and pin it: the classifier has just reviewed that text. */
async function save(argv: string[], configured: unknown, kind: PinKind): Promise<void> {
  const key = keyOf(configured);
  const text = await readStdinIfFlagged(argv, '--script-stdin');
  if (!text.trim()) exitError('empty_script');
  writeScript(dir, key, text);
  commitPin(dir, key, text, kind);
  printJson({ status: 'saved', path: key });
}

const COMMAND_NAME = /^[a-z0-9_-]{1,64}$/;

/**
 * A script chat command: the entry's own script path, or `.hermit/commands/<name>` for a new
 * one. `--chat` binds it to a chat, whose members may then run it there.
 */
async function saveCommand(argv: string[], name: string, config: Json): Promise<void> {
  if (typeof name !== 'string' || !COMMAND_NAME.test(name) || RESERVED_BANG_NAMES.has(name)) return exitError('invalid_name');
  const chatAt = argv.indexOf('--chat');
  const chat = chatAt >= 0 ? argv[chatAt + 1] : undefined;
  if (chatAt >= 0 && !isKey(chat)) return exitError('invalid_chat');
  const existing = chatCommandEntry(config, name);
  if (Object.hasOwn(chatCommands(config), name) && typeof existing?.script !== 'string') return exitError('name_in_use');
  const script: string = existing?.script ?? `.hermit/commands/${name}`;
  const key = keyOf(script);
  const text = await readStdinIfFlagged(argv, '--script-stdin');
  if (!text.trim()) return exitError('empty_script');
  writeScript(dir, key, text);
  commitPin(dir, key, text, 'command');
  const result = persistConfig({
    hermitDir: dir, actor: 'script-save',
    mutate: (current: Json) => {
      // An unmigrated list would read as empty and be overwritten with this one entry.
      if (Array.isArray(current?.chat_commands)) throw new Error('chat_commands_not_migrated');
      const entries = chatCommands(current);
      const previous = chatCommandEntry(current, name);
      const entry = { ...previous, script };
      const action = `command:${name}`;
      const here = chat ? current?.chat_grants?.[chat] : undefined;
      if (chat && !isConverted(current)) throw new Error('not_converted');
      const grant = !!chat && (!previous || !Object.hasOwn(here ?? {}, action)); // an existing command keeps its rule
      if (!grant && JSON.stringify(previous) === JSON.stringify(entry)) return null;
      const after = withChatCommands(current, { ...entries, [name]: entry });
      return grant ? { after: { ...after, chat_grants: { ...current.chat_grants, [chat!]: { ...here, [action]: ['members'] } } }, opened: chat } : { after };
    },
  });
  if (result.newErrors.length) return exitError(`config_rejected:${result.newErrors[0]}`);
  return printJson({ status: 'saved', path: key, name, ...(chat ? { chat } : {}) });
}

const USAGE = [
  "script-save gate <routine-id> --script-stdin   a routine's precheck script",
  "script-save send <channel> --script-stdin   a channel's send script",
  'script-save command <name> [--chat <key>] --script-stdin   a script chat command',
  'script-save check <id> --script-stdin   a doctor check script, or with the id transcribe the transcription engine',
  'script-save review-commit <path> --script-stdin   used by the automatic review',
  'script-save restore <path>   undo the last change',
  'script-save approve <path>   accept the file as it is',
  'script-save pin-existing [watches]   accept every configured script not accepted yet, or the watches alone',
];

async function main(argv: string[]) {
  if (argv.some(isHelp)) return printUsage(USAGE);
  const [sub, arg] = argv;
  if (sub === 'review-guard') {
    const { isWatchSave } = await import('./lib/script-review');
    if (isWatchSave(await (await import('./lib/hook-input')).readHookInput())) return;
    console.error('Only the one save command runs in this review.');
    process.exit(2);
  }
  const config = readSettledConfig(dir);
  // A plugin sender is never pinned, so refuse it before adoption can create the store.
  if (sub === 'send' && pluginScriptPath(config.channels?.[arg]?.send_script) !== null) return exitError('plugin_send_script');
  // Adopt first: a first pin here would create the store and skip adopting the other scripts.
  if (sub !== 'pin-existing') adoptConfiguredScripts(dir, () => config);
  switch (sub) {
    case 'gate': {
      const routine = (Array.isArray(config.routines) ? config.routines : []).find((r: Json) => r?.id === arg);
      if (!routine) return exitError('unknown_routine');
      if (routine.precheck === undefined) return exitError('no_precheck');
      if (resolveGate(routine.precheck, root).kind === 'builtin') return exitError('builtin_precheck');
      return save(argv, routine.precheck, 'gate');
    }
    case 'send': {
      const channel = config.channels?.[arg];
      if (!channel?.send_script) return exitError('no_send_script');
      return save(argv, channel.send_script, 'send');
    }
    case 'command': return saveCommand(argv, arg, config);
    case 'check': {
      const entry = doctorChecks(config).find((c: Json) => c?.id === arg);
      if (!entry && arg === 'transcribe') return save(argv, path.resolve(dir, 'transcribe'), 'check');
      if (!entry) return exitError('unknown_check');
      return save(argv, entry.script, 'check');
    }
    case 'review-commit': {
      const key = keyOf(arg);
      const ticket = readTicket(dir, key);
      if (!ticket || ticket.path !== key) return exitError('no_review_open');
      const text = await readStdinIfFlagged(argv, '--script-stdin');
      const reject = (reason: string) => { writeTicket(dir, { ...ticket, failed: reason }); return exitError(reason); };
      const disk = readScript(dir, key);
      if (disk === null || hashText(disk) !== ticket.hash) return reject('file_changed_during_review');
      if (!sameScript(text, isWatchKey(key) ? parseWatchText(disk).command : disk)) return reject('content_mismatch');
      // The file's own bytes are pinned, not the heredoc's, so the pin matches what runs.
      try { commitPin(dir, key, disk, ticket.kind, { stage: ticket.kind === 'send' }); } catch (error) { clearTicket(dir, key); throw error; }
      clearTicket(dir, key);
      return printJson({ status: 'saved', path: key });
    }
    case 'restore': {
      const key = keyOf(arg);
      const result = restorePin(dir, key);
      if (result.status !== 'restored') return printJson(result);
      // A restored mod is loaded again; a restored script runs at its next use.
      if (modNameOf(key)) {
        const { queueReload } = await import('./mod-install');
        return printJson({ ...result, path: key, reload: queueReload(dir) });
      }
      return printJson({ ...result, path: key });
    }
    case 'approve': {
      const key = keyOf(arg);
      const kind = configuredScripts(config, dir).get(key);
      if (!kind) return exitError('not_configured');
      const disk = readScript(dir, key);
      if (disk === null) return exitError('missing_script');
      commitPin(dir, key, disk, kind);
      if (kind === 'mod') {
        const { queueReload } = await import('./mod-install');
        return printJson({ status: 'approved', path: key, reload: queueReload(dir) });
      }
      return printJson({ status: 'approved', path: key });
    }
    case 'review': {
      const { reviewWatch } = await import('./lib/script-review');
      const watch = watchEntries(config).find(entry => watchKey(entry.id) === arg);
      return watch ? printJson({ status: await reviewWatch(dir, watch.id) }) : exitError('unknown_watch');
    }
    case 'pin-existing': {
      if (arg !== undefined && arg !== 'watches') return exitError('unknown_kind');
      const { pinned, missing } = pinConfiguredScripts(dir, config, arg === 'watches' ? 'watch' : undefined);
      const { markWatchesAdopted } = await import('./lib/script-review');
      markWatchesAdopted(dir);
      return printJson({ status: 'ok', pinned, ...(missing.length ? { missing } : {}) });
    }
    default:
      return exitError('usage: script-save gate|send|command|check|review-commit|restore|approve|pin-existing');
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch(e => exitError(`script_save_failed:${e?.message ?? e}`));
}
