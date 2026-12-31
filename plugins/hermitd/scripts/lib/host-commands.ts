// Who may have the agent run a host command (docker, ssh, a force push, or any `Bash(...)` rule the lab wrote in `grants`)
// or use a connected tool the lab named there. settings-gate.ts asks this for every shell command and tool-grant-gate.ts
// for every connected tool. Silence leaves the call to Claude Code, as for any other.

import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { hostRules, openToWords, ruleFor, toolGrants, type Place } from './access';
import { rulesFor } from './bash-rules';
import { agentId, unattendedSession } from './cc-compat';
import { cachedParentChat } from './channel-chats';
import { isPlainObject } from './config-read';
import { parseKey } from './conversation-key';
import { access, hermitDir, isInjected, othersWrote, verdictOf, type RoutineOrigin } from './turn-origin';
import { innerCommand } from './watch-text';

type Json = any;

/** The rules a turn does not meet. With a `reason` that is the whole answer; without one, someone who holds them has to be asked. */
export type HostRefusal = { rules: string[]; what: string; reason?: string; standing?: string };

const quoted = (rules: string[]) => rules.map(rule => `\`${rule}\``).join(' and ');

/** How a refusal speaks of what was asked for. */
type Words = { what: string; it: string; others: string; report: string };
const COMMAND: Words = { what: 'a host command', it: 'this command matches', others: 'Nothing was run. Other commands have rules of their own, so this says nothing about them.',
  report: 'Put the exact command and why it is needed in your report: the main agent runs it when someone who may asks for it.' };
const TOOL: Words = { what: 'a connected tool', it: 'this call uses', others: 'The tool was not called. Other tools have rules of their own, so this says nothing about them.',
  report: 'Put the exact call with its values and why it is needed in your report: the main agent makes it when someone who may asks for it.' };
const SERVER_FILE: Words = { what: 'the MCP servers in .mcp.json', it: 'a change of `.mcp.json` takes', others: 'Nothing was changed. Other files have rules of their own, so this says nothing about them.',
  report: 'Put the exact change and why it is needed in your report: the main agent makes it when someone who may asks for it.' };

function placeOf(o: RoutineOrigin): Place {
  if (o.kind !== 'channel') return { source: '', conversation: '', chatId: '', parent: { status: 'none' } };
  const { source, chat } = parseKey(o.key);
  return o.sender ?? { source, conversation: o.key, chatId: chat, parent: cachedParentChat(hermitDir(), source, chat) };
}

/** Why this command may not run in this turn, or null when it may, or when no rule covers it. */
export function hostRefusal(command: string, payload: Json, origin: () => RoutineOrigin): HostRefusal | null {
  return refusal(rulesFor(command, hostRules(access().policy)), COMMAND, payload, origin);
}

/** The same for a call of a connected tool. One that no grant covers is open to `members`, so it is never refused. */
export const toolRefusal = (tool: string, payload: Json, origin: () => RoutineOrigin): HostRefusal | null =>
  refusal([tool], TOOL, payload, origin);

/** The same for a write of the agent's own `.mcp.json`, which adds a server as `claude mcp add` does. */
export const serverFileRefusal = (payload: Json, origin: () => RoutineOrigin): HostRefusal | null =>
  refusal(rulesFor('claude mcp add x', hostRules(access().policy)), SERVER_FILE, payload, origin);

function refusal(covered: string[], { what, it, others, report }: Words, payload: Json, origin: () => RoutineOrigin): HostRefusal | null {
  const { config, policy } = access();
  // Only a folder set up as an agent has people to tell apart.
  if (!covered.length || !fs.existsSync(path.join(hermitDir(), 'config.json'))) return null;
  const o = origin();
  // Whoever types in a session, or opened one by hand, has the host already. A turn whose opener is lost may be a chat's.
  if (o.kind !== 'channel' && !(o.kind === 'unknown' && o.lost) && (!unattendedSession() || (o.kind === 'terminal' && o.proven))) return null;
  const by = 'by' in o ? o.by ?? [] : [];
  if (by.includes('host')) return null;
  const place = placeOf(o);
  const asked = o.kind === 'channel' && o.sender !== undefined;
  const proven = o.kind === 'channel' && o.proven;
  const rules = covered.filter(rule => {
    const { lists } = ruleFor(config, policy, place, rule);
    return !lists.every(list => list.includes('members') || (by.length > 0 && by.every(work => list.includes(work))))
      && !(asked && proven && verdictOf(o, rule)?.allowed);
  });
  if (!rules.length) return null;
  const refused = { rules, what: `${what} (${rules.join(', ')})${by.length ? ` in ${by.join(', ')}` : ''}` };
  if (isInjected(payload)) return { ...refused, reason: `Refused: this matches ${quoted(rules)}. A command a skill runs while it loads cannot be checked: run it as an ordinary command instead. ${others}` };
  if (o.kind === 'channel' && o.sender && (!o.wake || proven) && !othersWrote(o)) {
    const closed = rules.find(rule => !verdictOf(o, rule)!.allowed);
    if (closed) return { ...refused, reason: `Refused: ${it} \`${closed}\`: ${openToWords(verdictOf(o, closed)!.who)}. ${others} Tell the person who asked in one line, in their language, who can ask for it.` };
  }
  if (!('wake' in o && o.wake) && 'joined' in o && (o.joined || ('forged' in o && o.forged))) {
    return { ...refused, reason: `Refused: ${it} \`${rules[0]}\`, and ${o.joined ? 'another message joined this turn, so nothing here shows one person asking for it'
      : 'this message did not come through the channel, so nothing here shows a person asking for it'}. ${others} Ask them to send the request again on its own, in their language.` };
  }
  // A helper reports to the main agent, which has the person who can ask.
  if (process.env.CLAUDE_JOB_DIR && agentId(payload) == null) {
    return { ...refused, reason: `Refused: ${it} ${quoted(rules)}, and no person asks in a helper's session. ${others} ${report}` };
  }
  if (!by.length) return refused;
  // The entry goes where today's rule is: one for the whole agent changes nothing in a chat that has its own.
  const entries = rules.map(rule => {
    const { keys: [key] } = ruleFor(config, policy, place, rule);
    const at = key?.startsWith('chat_grants.') ? key.replace(/\.(?:Bash\(|mcp__).*$/i, '') : 'grants';
    const written = key?.slice(at.length + 1);
    // The lab may have written the tool's name in other capitals. One its server's entry covers has no list of its own yet.
    const own = written === undefined || written.toLowerCase() === rule.toLowerCase();
    return `\`${at}."${own ? written ?? rule : rule}"\`${own ? '' : ` (who is there today is in \`${key}\`)`}`;
  });
  return { ...refused, standing: ` Say in the question that the yes can be for this once or from now on. From now on is a change of its own, asked for by someone who may change rights: ${entries.join(' and ')} ${rules.length > 1 ? 'each keep' : 'keeps'} who is there today and also ${rules.length > 1 ? 'name' : 'names'} ${by.map(work => `"${work}"`).join(' and ')}.` };
}

/** The command a saved watch runs, past the poller that starts it. */
const watched = (command: unknown): string => typeof command === 'string' ? innerCommand(command) : '';

function entriesIn(value: string): Json[] | null {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : isPlainObject(parsed) ? [parsed] : null;
  } catch { return null; }
}

/**
 * The host commands and connected tools a change of a routine or watch would hand to whoever makes it: the rules that name it, and the ones a
 * new watch command matches. Turning one on or off, or removing it, hands over nothing. `lone` says `dotted` still
 * points at the entry it did when the call started.
 */
export function standingWorkRights(kind: 'routine' | 'watch', verb: string, dotted: string, value: string, lone: boolean): string[] {
  const { config, policy } = access();
  const rules = hostRules(policy);
  const start = `${kind}:`;
  const naming = new Map<string, string[]>();
  const named = [...rules, ...toolGrants(policy)];
  for (const granted of [policy.grants, ...Object.values(policy.chat_grants)]) {
    for (const rule of named) for (const item of granted[rule] ?? []) {
      if (item.startsWith(start)) naming.set(item.slice(start.length), [...naming.get(item.slice(start.length)) ?? [], rule]);
    }
  }
  const [, index, field] = /^\w+(?:\.(\d+))?(?:\.(.+))?$/.exec(dotted) ?? [];
  if (field === 'enabled' || (verb === 'unset' && !field)) return [];
  const saved = kind === 'routine' ? config?.routines : config?.monitors;
  const list: Json[] = Array.isArray(saved) ? saved : [];
  const every = [...naming.values()].flat();
  let found: string[];
  if (field) {
    found = lone ? [...naming.get(String(list[Number(index)]?.id)) ?? [], ...(field === 'id' ? naming.get(value.replace(/^"|"$/g, '')) ?? [] : [])] : every;
    if (kind === 'watch' && field === 'command') {
      let command = value;
      try { command = JSON.parse(value); } catch { /* a bare word */ }
      found.push(...rulesFor(watched(command), rules));
    }
  } else {
    const same = (entry: Json, prior: Json) => prior !== undefined && isDeepStrictEqual({ ...entry, enabled: null }, { ...prior, enabled: null });
    const changed = entriesIn(value)?.filter(entry => !same(entry, list.find(item => item?.id === entry?.id)));
    found = !changed ? every : changed.flatMap(entry => [...naming.get(String(entry?.id)) ?? [], ...(kind === 'watch' ? rulesFor(watched(entry?.command), rules) : [])]);
  }
  return [...new Set(found)];
}
