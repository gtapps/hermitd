// Who a native permission prompt reaches through the channel relay.
import path from 'node:path';
import { getEnabledChannels } from './channel-config';
import { channelStateDir } from './channel-token';
import { readJson as readJsonFile } from './cli';
import { channelPluginRoot } from './plugin-access';

type Json = any;

/**
 * True when an enabled channel's access.json lists at least one paired user. False means unknown,
 * not nobody: a channel plugin can keep its own list or relay prompts to another chat.
 */
export function permissionRelayReachesAnyone(
  hermitRoot: string, config: Json, readJson: (file: string) => Json = readJsonFile,
): boolean {
  return getEnabledChannels(config).some((name) => {
    const access = readJson(path.join(channelStateDir(hermitRoot, name, config.channels[name]), 'access.json'));
    return Array.isArray(access?.allowFrom) && access.allowFrom.length > 0;
  });
}

/**
 * True when an enabled channel can deliver a prompt's Allow / Deny: it has someone paired, or its plugin declares
 * `channel.permission_relay` because it sends prompts by its own settings.
 */
export function permissionRelayAvailable(hermitRoot: string, config: Json): boolean {
  return permissionRelayReachesAnyone(hermitRoot, config) || getEnabledChannels(config).some((name) => {
    const root = channelPluginRoot(hermitRoot, name, config.channels[name]);
    return root !== null && readJsonFile(path.join(root, '.claude-plugin', 'hermit-meta.json'))?.channel?.permission_relay === true;
  });
}
