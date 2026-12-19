// A script chat command (`chat_commands.<name>` entry with `script`), run by the core mod's
// bridge for a member or controller who sent `!<name> [text]`.
//
// Only the reviewed text runs (lib/script-pins.ts, kind `command`): a script that changed
// is reviewed first, and the asker hears that it is being checked. The sender's text is one
// argv value, never shell input. The reply goes straight to the asking chat and is never
// appended to the agent's conversation, so what the script prints is not model input.

import { chatCommandEntry } from './chat-commands';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

import { readSettledConfig } from './config-read';
import { loadMessages } from './messages';
import { DEFAULT_GATE_TIMEOUT_S } from './routines/gate';
import { pinKey, pinState, storedText } from './script-pins';
import { reviewEnv, reviewScript } from './script-review';

type Json = any;

/** The reply cap, as for a mod command's output. */
export const OUTPUT_CAP = 4000;

export function scriptEntry(config: Json, name: string): Json | null {
  const entry = chatCommandEntry(config, name);
  return entry?.enabled !== false && typeof entry?.script === 'string' && entry.script.trim() ? entry : null;
}

/** The script's output, or a status line prefixed by the command name when it gave none. */
function execute(name: string, abs: string, cwd: string, args: string | null): string {
  const result = spawnSync(abs, args === null ? [] : [args], {
    cwd, env: reviewEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    timeout: DEFAULT_GATE_TIMEOUT_S * 1000, killSignal: 'SIGKILL', maxBuffer: 1 << 20,
  });
  if (result.error && (result.error as NodeJS.ErrnoException).code !== 'ETIMEDOUT') return `!${name} failed to start (${(result.error as NodeJS.ErrnoException).code ?? 'error'}).`;
  if (result.signal) return `!${name} stopped after ${DEFAULT_GATE_TIMEOUT_S} s.`;
  const out = (result.stdout ?? '').trim();
  if (result.status !== 0) return `!${name} failed (exit ${result.status})${out ? `:\n${out}` : '.'}`;
  return out || `!${name} returned no output.`;
}

/**
 * Runs `!name` and sends each reply through `send`, in order: a changed script first gets
 * a line saying it is being checked, then its output once a review approves it.
 */
export async function runChatScript(hermitDir: string, name: string, args: string | null, send: (text: string, final: boolean) => Promise<void>): Promise<string> {
  const config = readSettledConfig(hermitDir);
  const m = loadMessages(hermitDir, config.language);
  const entry = scriptEntry(config, name);
  const key = entry ? pinKey(hermitDir, entry.script) : null;
  if (!entry || !key) { await send(`!${name} is not available.`, true); return 'unavailable'; }
  const root = path.dirname(path.resolve(hermitDir));
  const reply = async (text: string) => send(text.length > OUTPUT_CAP ? `${text.slice(0, OUTPUT_CAP)}\n[cut at ${OUTPUT_CAP} characters]` : text, true);
  const pin = pinState(hermitDir, key);
  if (pin.state === 'missing') { await send(`!${name} is not available.`, true); return 'missing'; }
  if (pin.state === 'blocked') { await send(m.t('chat_command_blocked', { name }), true); return 'blocked'; }
  if (pin.state !== 'pinned') {
    await send(m.t('chat_command_checking', { name }), false);
    const review = reviewScript(hermitDir, key, 'command', { approved: storedText(hermitDir, pin.entry?.hash) });
    if (review.outcome === 'refused') { await send(m.t('chat_command_blocked', { name }), true); return 'blocked'; }
    if (review.outcome === 'failed') { await send(m.t('chat_command_unreviewed', { name }), true); return 'unreviewed'; }
  }
  await reply(execute(name, path.join(root, key), root, args));
  return 'ran';
}
