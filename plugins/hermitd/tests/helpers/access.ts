import { convertAccess } from '../../scripts/lib/access-migrate';
import { ACCESS_KEYS, ACCESS_MARK, isConverted } from '../../scripts/lib/access';

const OLD = ['default_chat_id', 'maintainer_channel_id', 'proposal_deciders'];
const has = (value: any, key: string) => value !== null && typeof value === 'object' && key in value;
const old = (config: any): boolean => 'operator_profile' in config
  || Object.values(config.channels ?? {}).some(entry => OLD.some(key => has(entry, key)))
  || Object.values(config.chat_commands ?? {}).some(entry => has(entry, 'allow'));

/**
 * A config written with the old access settings, as the upgrade leaves it. `dmOf` is the person the channel says a
 * home chat is private with. A fixture may add old settings to a config that is already converted: they are converted
 * too, on top of what it has.
 */
export function upgraded<T>(config: T, dmOf: string | null = null): any {
  const copy: any = JSON.parse(JSON.stringify(config));
  if (isConverted(copy) && !old(copy)) return copy;
  const kept = Object.fromEntries(ACCESS_KEYS.filter(key => key in copy).map(key => [key, copy[key]]));
  for (const key of ACCESS_KEYS) delete copy[key];
  if (copy.chat_commands && !Array.isArray(copy.chat_commands)) delete copy.chat_commands[ACCESS_MARK];
  convertAccess(copy, () => dmOf);
  for (const [key, value] of Object.entries(kept)) {
    if (value !== null && typeof value === 'object') copy[key] = { ...value, ...copy[key] };
    else copy[key] = value;
  }
  return copy;
}

/** `upgraded` for a config held as text. Text that is not a JSON object stays as it is. */
export function upgradedText(text: string): string {
  try { return JSON.stringify(upgraded(JSON.parse(text))); } catch { return text; }
}
