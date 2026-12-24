/**
 * A channel plugin that keeps its own list of who may write can ship a script that reads and
 * changes it, declared in its `.claude-plugin/hermit-meta.json`:
 *   { "channel": { "access_script": "access.ts" } }
 * The contract is in docs/channel-plugins.md § Access script. A light module: the settings gate loads it.
 */
import path from 'node:path';
import { channelStateDir } from './channel-token';
import { readJson } from './cli';
import { pluginFileArgv, pluginInstallRoot } from './plugin-install';
import { clip, safeForLLM } from './sanitize';

type Json = any;

const TIMEOUT_MS = 20_000;
const REACHES = ['chat', 'connection', 'connections'] as const;

export interface AccessList {
  allowed: string[];
  /** What being on the list opens: this chat, every chat on its connection, or on several connections. */
  reach: typeof REACHES[number];
  /** Can someone on this list answer a tool permission prompt from chat? */
  can_approve: boolean;
  /** Does a change wait for the agent's next start? */
  restart: boolean;
  /** What the plugin wants said with the list, such as another place that also decides. */
  note?: string;
}

export interface AccessRefusal { status: 'refused'; reason: string; detail?: string }

/** The channel plugin's folder for this project, or null when it is not installed. */
export function channelPluginRoot(hermitDir: string, channel: string, entry: Json): string | null {
  return pluginInstallRoot(hermitDir, `${entry?.plugin ?? channel}@${entry?.marketplace ?? 'claude-plugins-official'}`);
}

/** The access script the channel's plugin declares, as a path inside `root`, or null when it declares none. */
export function accessScript(hermitDir: string, channel: string, entry: Json): { root: string; file: string } | null {
  const root = channelPluginRoot(hermitDir, channel, entry);
  const file = root && readJson(path.join(root, '.claude-plugin', 'hermit-meta.json'))?.channel?.access_script;
  return typeof file === 'string' && file.trim() ? { root: root!, file: file.trim() } : null;
}

/** Runs `show`, `add` or `remove` for one chat. Throws a token when the script fails or answers outside the contract. */
export function runAccessScript(
  hermitDir: string, channel: string, entry: Json, script: { root: string; file: string },
  verb: 'show' | 'add' | 'remove', chat: string, ids: string[] = [],
): AccessList | AccessRefusal {
  const run = pluginFileArgv(script.root, script.file);
  if ('error' in run) throw new Error(`access_script_unusable:${run.error}`);
  const result = Bun.spawnSync([...run.argv, verb, chat, ...ids], {
    cwd: path.dirname(path.resolve(hermitDir)), stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: TIMEOUT_MS,
    env: {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      HERMIT_DIR: path.resolve(hermitDir),
      CHANNEL_STATE_DIR: path.resolve(channelStateDir(hermitDir, channel, entry)),
    },
  });
  let out: Json = null;
  try { out = JSON.parse(result.stdout.toString()); } catch { /* reported below */ }
  if (!result.success) {
    const token = typeof out?.error === 'string' ? `:${clip(safeForLLM(out.error), 200)}` : '';
    throw new Error(`access_script_failed${token}`);
  }
  if (out?.status === 'refused' && /^[a-z0-9_]{1,64}$/.test(out.reason)) {
    return { status: 'refused', reason: out.reason, ...(typeof out.detail === 'string' ? { detail: clip(safeForLLM(out.detail), 500) } : {}) };
  }
  if (!Array.isArray(out?.allowed) || !out.allowed.every((id: unknown) => typeof id === 'string')
    || !REACHES.includes(out.reach) || typeof out.can_approve !== 'boolean' || typeof out.restart !== 'boolean') {
    throw new Error('access_script_invalid');
  }
  return { allowed: out.allowed, reach: out.reach, can_approve: out.can_approve, restart: out.restart,
    ...(typeof out.note === 'string' ? { note: clip(safeForLLM(out.note), 500) } : {}) };
}
