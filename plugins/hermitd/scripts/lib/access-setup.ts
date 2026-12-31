// One change to who may do what and where messages go, shown before it is saved and then saved whole.
// `settings-edit access-setup` runs it; the settings gate reads the same proposal to say what it would change.

import { isDeepStrictEqual } from 'node:util';
import { validate } from '../validate-config';
import { type AccessPolicy, accessPolicy, agentRule, areaRights, destinationsFor, heldOn, questionChats, routesFor, SEND_KINDS } from './access';
import { isPlainObject } from './config-read';
import { parseKey } from './conversation-key';
import { sha256 } from './hash';

type Json = any;

/** The keys a proposal may change. Each entry replaces the one of that name; `null` removes it. */
export const SETUP_KEYS = ['groups', 'grants', 'routes', 'send'] as const;
type SetupKey = typeof SETUP_KEYS[number];
export type SetupChange = { path: string; before: Json; after: Json };

export function parseProposal(text: string): Record<SetupKey, Record<string, Json>> {
  let value: Json;
  try { value = JSON.parse(text); } catch { throw new Error('invalid_proposal:not JSON'); }
  if (!isPlainObject(value)) throw new Error('invalid_proposal:expected an object');
  for (const [key, entries] of Object.entries(value)) {
    if (!SETUP_KEYS.includes(key as SetupKey)) throw new Error(`invalid_proposal:unknown key ${JSON.stringify(key)}`);
    if (!isPlainObject(entries) || Object.hasOwn(entries, '__proto__')) throw new Error(`invalid_proposal:${key} must be an object of names`);
  }
  // JSON.parse keeps the last of two equal keys without a word, so what was shown and what was meant could differ.
  const names = [...text.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?/g)].filter(match => match[1]).length;
  const count = (node: Json): number => Array.isArray(node) ? node.reduce((sum, item) => sum + count(item), 0)
    : isPlainObject(node) ? Object.values(node).reduce((sum: number, item) => sum + 1 + count(item), 0) : 0;
  if (names !== count(value)) throw new Error('invalid_proposal:a name appears twice');
  return Object.fromEntries(SETUP_KEYS.map(key => [key, value[key] ?? {}])) as Record<SetupKey, Record<string, Json>>;
}

/** What the proposal changes in this config, one entry each. An entry already as proposed is no change; with no config to compare, every entry is one. */
export function setupChanges(config: Json | null, proposal: Record<SetupKey, Record<string, Json>>): SetupChange[] {
  return SETUP_KEYS.flatMap(key => Object.entries(proposal[key]).flatMap(([name, after]) => {
    const before = isPlainObject(config?.[key]) && Object.hasOwn(config[key], name) ? config[key][name] : null;
    return config !== null && isDeepStrictEqual(before, after) ? [] : [{ path: `${key}.${name}`, before, after }];
  }));
}

/** The config with those changes in it. */
export function withSetup(config: Json, changes: SetupChange[]): Json {
  const after = structuredClone(config);
  for (const { path, after: value } of changes) {
    const [key, name] = [path.slice(0, path.indexOf('.')), path.slice(path.indexOf('.') + 1)];
    after[key] = { ...after[key] };
    if (value === null) delete after[key][name];
    else after[key][name] = value;
  }
  return after;
}

const canonical = (node: Json): Json => Array.isArray(node) ? node.map(canonical)
  : isPlainObject(node) ? Object.fromEntries(Object.keys(node).sort().map(key => [key, canonical(node[key])])) : node;

/** Every rule and kind of message that uses a group or route by name, whether the config writes it or a default does. */
function references(config: Json, policy: AccessPolicy, key: string, name: string): string[] {
  const rules = (raw: Json, at: string) => Object.entries(isPlainObject(raw) ? raw : {})
    .filter(([, list]) => Array.isArray(list) && list.includes(name)).map(([action]) => `${at}.${action}`);
  if (key === 'groups') {
    return [...rules(config.grants, 'grants'), ...Object.entries(isPlainObject(config.chat_grants) ? config.chat_grants : {})
      .flatMap(([chat, raw]) => rules(raw, `chat_grants.${chat}`))];
  }
  return [...new Set([...SEND_KINDS.keys(), ...Object.keys(policy.send)])]
    .filter(kind => routesFor(policy, kind).includes(name)).map(kind => `send.${kind}`);
}

const BROADCAST = 'Everyone in the chosen chat will see what the agent sends there, whatever their grants.';
const SIGN_IN = 'Sign-in links for tools go to this chat too. Whoever opens one connects their own account.';
const PLACE = 'New questions for whoever runs the agent are answered only there or on the agent\'s host. A yes in any other chat does not count. A question already asked can still be answered where it was asked.';

export type SetupRequest = { verb: string; digest?: string; reuse: string[]; proposal: string };
export type SetupResult = { stop: Json } | { reply: Json; written: string[] };

/** `preview` only answers. `apply` changes `config` in place when nothing moved since the preview and every reused name was confirmed. */
export function accessSetup(config: Json, { verb, digest, reuse, proposal: text }: SetupRequest): SetupResult {
  const refuse = (reason: string, more: Json = {}): SetupResult => ({ stop: { status: 'refused', reason, ...more } });
  const policy = accessPolicy(config);
  // Before the upgrade converts this agent, new settings would do nothing.
  if (policy.state !== 'configured') return refuse('not_converted');
  const proposal = parseProposal(text);
  const changes = setupChanges(config, proposal);
  if (!changes.length) return { stop: { status: 'unchanged' } };

  const after = withSetup(config, changes);
  const prior = validate(config).errors;
  const errors = validate(after).errors.filter(error => !prior.includes(error));
  if (errors.length) return refuse('invalid_config', { errors });

  const stamp = sha256(JSON.stringify([canonical(config), canonical(proposal)])).slice(0, 16);
  const next = accessPolicy(after);
  const reused = changes.filter(({ path, before }) => before !== null && /^(?:groups|routes)\./.test(path)).map(({ path, before, after: value }) => {
    const [key, name] = [path.slice(0, 6), path.slice(7)];
    return { name, kind: key, before, after: value, used_by: references(config, policy, key, name) };
  });

  if (verb === 'preview') {
    const kinds = [...new Set([...SEND_KINDS.keys(), ...Object.keys(next.send)])];
    const reach = kinds.map(kind => ({ kind, chats: destinationsFor(after, next, kind).chats.map(chat => chat.key), was: destinationsFor(config, policy, kind).chats.map(chat => chat.key) }));
    const seen = new Map<string, string[]>();
    for (const { kind, chats, was } of reach) for (const chat of chats) if (!was.includes(chat)) seen.set(chat, [...seen.get(chat) ?? [], kind]);
    const signIn = reach.filter(({ kind, chats, was }) => kind === 'operator_question' && chats.some(chat => !was.includes(chat)));
    const closed = kinds.flatMap(kind => destinationsFor(after, next, kind).closed.map(route => ({ kind, route })));
    const unanswered = (of: Json, rules: AccessPolicy) => questionChats(of, rules).filter(chat => {
      const { source, chat: chatId } = parseKey(chat);
      return !heldOn(of, rules, { source, conversation: chat, chatId, parent: { status: 'none' } }, ['answer:questions']);
    });
    const before = unanswered(config, policy);
    const nobody = unanswered(after, next).filter(chat => !before.includes(chat));
    const lists = Object.entries(proposal.grants).flatMap(([, list]) => Array.isArray(list) ? list : []);
    const used = Object.fromEntries([...new Set(lists)].filter(name => Object.hasOwn(next.groups, name) && !Object.hasOwn(proposal.groups, name)).map(name => [name, next.groups[name]]));
    // A right with a rule of its own does not follow its area's.
    const areas = Object.fromEntries(Object.entries(proposal.grants).filter(([name, list]) => Array.isArray(list) && areaRights(name).length).map(([name, list]) => {
      const covers = areaRights(name).filter(right => agentRule(next, right).key === `grants.${name}`);
      const lost = covers.filter(right => !list.includes('members') && agentRule(policy, right).list.includes('members'));
      return [name, { covers, ...(lost.length ? { members_lose: lost } : {}) }];
    }));
    const say = [...(seen.size ? [BROADCAST, ...(signIn.length ? [SIGN_IN] : [])] : []), ...(changes.some(({ path, after: value }) => path === 'send.operator_question' && value !== null) ? [PLACE] : [])];
    return { stop: {
      digest: stamp, changes,
      ...(Object.keys(areas).length ? { areas } : {}),
      ...(reused.length ? { reused } : {}),
      ...(Object.keys(used).length ? { existing_groups: used } : {}),
      ...(seen.size ? { new_messages: Object.fromEntries(seen) } : {}),
      ...(closed.length ? { unreachable: closed } : {}),
      ...(nobody.length ? { nobody_answers: nobody } : {}),
      ...(say.length ? { say } : {}),
    } };
  }
  if (digest !== stamp) return refuse('stale_proposal');
  const missing = reused.map(row => row.name).filter(name => !reuse.includes(name));
  if (missing.length || reuse.some(name => !reused.some(row => row.name === name))) return refuse('reused_names_unconfirmed', { names: reused.map(row => row.name) });
  for (const key of SETUP_KEYS) if (after[key] !== undefined) config[key] = after[key];
  return { reply: { saved: changes.map(({ path }) => path) }, written: SETUP_KEYS.flatMap(key => Object.keys(proposal[key]).map(name => `${key}.${name}`)) };
}
