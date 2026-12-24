// Who a native permission prompt reaches through the channel relay.
import path from 'node:path';
import { getEnabledChannels } from './channel-config';
import { channelStateDir } from './channel-token';
import { readJson as readJsonFile } from './cli';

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
