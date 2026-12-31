// Reading the channels{} block of config.json. Shared by the booter and doctor
// so neither has to import the other.

import { channelStateDir } from './channel-token';

type Json = any;

/** A valid POSIX shell / env-var identifier. Re-exported by validate-config.ts. */
export const ENV_VAR_RE = /^[A-Z_][A-Z0-9_]*$/;

/** Any name a POSIX shell accepts as a variable, lower case included (`http_proxy`). */
export const SHELL_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Channels `lib/channel-send.ts` can POST to directly; keep in step with its SENDERS. */
export const DIRECT_SEND_CHANNELS: readonly string[] = ['telegram', 'discord'];

/**
 * The file a `plugin:<file>` send_script names inside the channel's own plugin, or null
 * for any other value (a project-relative script). Shape only; channel-send resolves it.
 */
export function pluginScriptPath(sendScript: unknown): string | null {
  if (typeof sendScript !== 'string') return null;
  const raw = sendScript.trim();
  return raw.startsWith('plugin:') ? raw.slice('plugin:'.length).trim() : null;
}

/** A channel's send_script when it is a project script that pins and reviews cover; else null. */
export function projectSendScript(channel: Json): string | null {
  const value = channel?.send_script;
  return typeof value === 'string' && value.trim() && pluginScriptPath(value) === null ? value : null;
}

/** Python-style truthiness: empty arrays/objects/strings are falsy. */
export function pyTruthy(v: Json): boolean {
  if (Array.isArray(v)) return v.length > 0;
  if (v && typeof v === 'object') return Object.keys(v).length > 0;
  return Boolean(v);
}

export function isDict(v: Json): boolean {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/** Yield [name, cfg] for channels whose config is a valid dict. */
export function* iterChannelConfigs(config: Json): Generator<[string, Json]> {
  const channels = 'channels' in config ? config.channels : {};
  if (!isDict(channels)) return;
  for (const [name, cfg] of Object.entries(channels)) {
    if (isDict(cfg)) yield [name, cfg];
  }
}

/** Yield [name, directory] for configured channel plugins. */
export function* channelStateDirs(hermitDir: string, config: Json): Generator<[string, string]> {
  if (!isDict(config)) return;
  for (const [name, cfg] of iterChannelConfigs(config)) {
    // A malformed `state_dir` names no folder; it must not throw out of a caller's gate.
    let dir: string;
    try { dir = channelStateDir(hermitDir, name, cfg); } catch { continue; }
    yield [name, dir];
  }
}

/** Return list of enabled channel names. */
export function getEnabledChannels(config: Json): string[] {
  const names: string[] = [];
  for (const [name, cfg] of iterChannelConfigs(config)) {
    if (pyTruthy('enabled' in cfg ? cfg.enabled : true)) names.push(name);
  }
  return names;
}

/** The name Claude Code gives the server of a channel's plugin. */
export const channelServer = (name: string, plugin = name): string => `plugin_${plugin}_${name}`.replace(/[^\w-]/g, '_');

/** Is this tool, or `mcp__<server>__*`, one of the agent's own channels'? A channel's key is its server's name, and Claude Code names a plugin's tools `mcp__plugin_<plugin>_<server>__<tool>`. */
export const isChannelTool = (config: Json, tool: string): boolean => getEnabledChannels(config ?? {}).some(key =>
  tool.toLowerCase().startsWith(`mcp__${channelServer(key, config.channels[key].plugin)}__`.toLowerCase()));

/**
 * `<NAME>_STATE_DIR` env key for a channel, or null when the name is not a
 * valid shell identifier. Both bare-host boot paths write these as
 * unquotable `export <key>=...` lines in a sourced env file, so an invalid
 * name must never reach one — it would abort the boot, and a hostile one
 * could inject a command. `apply-settings.ts`'s `channel-env` op must reject
 * the same names at setup time rather than writing a key hermitd-start will
 * silently refuse to export.
 */
export function channelStateDirKey(chName: string): string | null {
  const key = `${chName.toUpperCase()}_STATE_DIR`;
  return ENV_VAR_RE.test(key) ? key : null;
}

/** Resolve reply tools against built-in and configured server names, longest first. */
export function replyToolChannel(toolName: string, config: Json): string | null {
  const match = /^(.*?)(?:__|_)reply$/i.exec(toolName);
  if (!match) return null;
  const segment = match[1].split('__').pop()!.replaceAll('-', '_').toLowerCase();
  const keys = [...new Set([
    'discord', 'telegram', 'imessage',
    ...[...iterChannelConfigs(config ?? {})].map(([key]) => key),
  ])];
  for (const key of keys.sort((a, b) => b.length - a.length)) {
    const normalized = key.replaceAll('-', '_').toLowerCase();
    if (segment === normalized || segment.endsWith(`_${normalized}`)) return key;
  }
  return null;
}

/**
 * The channel of a plugin's `send_message` tool, which sends an update that answers no prompt. Only a
 * plugin's own tool counts: other MCP servers offer a `send_message` too.
 */
export function messageToolChannel(toolName: string, config: Json): string | null {
  const match = /^mcp__(plugin_.+)__send_message$/.exec(toolName);
  const key = match && replyToolChannel(`${match[1]}__reply`, config);
  const plugin = key && config?.channels?.[key]?.plugin;
  const plain = (name: string) => name.replaceAll('-', '_').toLowerCase();
  return plugin && plain(match![1]) !== plain(`plugin_${plugin}_${key}`) ? null : key;
}
