/**
 * What a channel plugin declares about itself in its `.claude-plugin/hermit-meta.json`:
 *   { "channel": { "access_script": "access.ts", "members_only": true } }
 * `access_script` reads and changes the plugin's own list of who may write. `members_only` makes every sender a plain
 * member, like the setting of that name. The contract is in docs/channel-plugins.md. A light module: the settings gate loads it.
 */
import path from 'node:path';
import { isDict } from './channel-config';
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

const channelMeta = (root: string | null): Json => root === null ? undefined : readJson(path.join(root, '.claude-plugin', 'hermit-meta.json'))?.channel;

/** Does the channel's installed plugin declare that all its senders are plain members? */
export const declaresMembersOnly = (hermitDir: string, channel: string, entry: Json): boolean =>
  channelMeta(channelPluginRoot(hermitDir, channel, entry))?.members_only === true;

/** The config with what each channel's plugin declares about it, for readers. It is never written to the file. */
export function withPluginTraits(hermitDir: string, config: Json): Json {
  const declared = Object.entries<Json>(isDict(config?.channels) ? config.channels : {})
    .filter(([name, entry]) => isDict(entry) && entry.members_only !== true && declaresMembersOnly(hermitDir, name, entry));
  return declared.length === 0 ? config : { ...config, channels: { ...config.channels,
    ...Object.fromEntries(declared.map(([name, entry]) => [name, { ...entry, members_only: true }])) } };
}

/** The access script the channel's plugin declares, as a path inside `root`, or null when it declares none. */
export function accessScript(hermitDir: string, channel: string, entry: Json): { root: string; file: string } | null {
  const root = channelPluginRoot(hermitDir, channel, entry);
  const file = channelMeta(root)?.access_script;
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
