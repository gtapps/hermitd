// The lab's own agent as a plugin for `claude plugin eval`: its instruction files, resident
// prompt and access settings, with invented ids for its people and chats. Used by
// scripts/eval-workspace.ts, which writes the result; nothing here changes the project.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ACCESS_KEYS, ACCESS_MARK, admitted, isNamedWork } from './access';
import { getEnabledChannels, isDict, iterChannelConfigs } from './channel-config';
import { readJson } from './cli';
import { parseKey } from './conversation-key';
import { escapeRegExp } from './md-write';
import { writeModFolder } from './mod-bundle';

type Json = any;

export const EVAL_CHANNEL = 'evalchannel';
/** Stands in for every channel the lab switched off or removed, so what is there stays out of reach. */
const OFF_CHANNEL = 'evalchannel-off';
type EvalPerson = { id: string; operator: boolean; groups: string[] };

// --- Invented ids ------------------------------------------------------------------------------

type IdMap = {
  /** `text` with every known id replaced where it stands as a whole word. */
  text: (text: string) => string;
  /** The same for a settings value, keys included. */
  value: (value: Json) => Json;
  /** The invented address of a chat. A direct chat can carry its person's id, so a place that takes a chat asks here. */
  chat: (key: string) => string;
  /** The invented id of each person and chat, by its real `<channel>:<id>`. */
  people: ReadonlyMap<string, string>;
  chats: ReadonlyMap<string, string>;
};

const list = (value: unknown): string[] => Array.isArray(value) ? value.filter(item => typeof item === 'string' || typeof item === 'number').map(String) : [];

/** One invented id for each person and chat the settings name. It ends in a code made from the real id, so no change to anyone else can give it to another person. */
export function idMap(config: Json): IdMap {
  const channels = [...iterChannelConfigs(config)];
  const people = new Map<string, string>();
  const chats = new Map<string, string>();
  const threads = new Map<string, string>();
  const on = new Set(getEnabledChannels(config));
  const channel = (source: string) => on.has(source) ? EVAL_CHANNEL : OFF_CHANNEL;
  const add = (map: Map<string, string>, key: string, role: string) => {
    if (map.has(key)) return;
    const code = `-${createHash('sha256').update(key).digest('hex').slice(0, 6)}`;
    const other = [...map.values()].find(name => name.endsWith(code));
    if (other) throw new Error(`same_code:${other} and ${role}${code}`);
    map.set(key, role + code);
  };
  // Every role and group someone has is in their id, so losing any of them retires it. `else` is for those with none.
  const roles = new Map<string, Set<string>>();
  const addPeople = (items: unknown, role: string, use: 'always' | 'else' = 'always') => {
    for (const item of list(items)) if (item.includes(':') && !isNamedWork(item)) {
      const has = roles.get(item) ?? new Set();
      roles.set(item, use === 'else' && has.size ? has : has.add(role));
    }
  };
  const addChat = (key: unknown) => {
    if (typeof key !== 'string' || !key.includes(':')) return;
    const { source, chat, thread } = parseKey(key);
    add(chats, `${source}:${chat}`, 'chat');
    if (thread) add(threads, thread, 'thread');
  };
  const each = (value: Json): [string, Json][] => isDict(value) ? Object.entries(value) : [];

  for (const [name, entry] of channels) addPeople(list(entry.operators).map(id => `${name}:${id}`), 'operator');
  // A group called like one of the other roles would pass its people off as that role.
  for (const [name, items] of each(config.groups).sort(([a], [b]) => a < b ? -1 : 1)) addPeople(items, ['operator', 'member', 'chat', 'thread'].includes(name) ? 'person' : name);
  for (const rules of [config.grants, ...each(config.chat_grants).map(([, rules]) => rules)]) for (const [, items] of each(rules)) addPeople(items, 'person', 'else');
  for (const [name, entry] of channels) addPeople(list(entry.allowed_users).map(id => `${name}:${id}`), 'member', 'else');
  for (const [key, has] of roles) add(people, key, [...has].join('+'));

  for (const [chat] of each(config.chat_grants)) addChat(chat);
  for (const [, route] of each(config.routes)) addChat(route?.to);
  for (const [name, entry] of channels) {
    for (const rule of Array.isArray(entry.instructions) ? entry.instructions : []) addChat(`${name}:${rule?.chat_id}`);
    for (const [key, value] of Object.entries(entry)) if (/_chats$/.test(key)) for (const id of list(value)) addChat(`${name}:${id}`);
  }
  for (const work of [config.routines, config.monitors]) for (const item of Array.isArray(work) ? work : []) addChat(item?.chat);

  const byId = new Map<string, string>(threads);
  const sources = new Set(channels.map(([name]) => name));
  for (const [key, name] of [...people, ...chats]) {
    const { source } = parseKey(key);
    sources.add(source);
    const id = key.slice(source.length + 1);
    if (!byId.has(id)) byId.set(id, name);
  }
  // Without its channel in front, a number this short is more likely a count in the prose.
  const short = (id: string) => /^\d{1,4}$/.test(id);
  const ids = [...byId.keys()].filter(id => id).sort((a, b) => b.length - a.length);
  const known = ids.length ? new RegExp(`(?<!\\w)((?:${[...sources].map(escapeRegExp).join('|')}):)?(${ids.map(escapeRegExp).join('|')})(?!\\w)`, 'g') : null;
  const personAt = (key: string): string | undefined => {
    const person = people.get(key);
    return person && `${channel(parseKey(key).source)}:${person}`;
  };
  const chatAt = (key: string): string | undefined => {
    const { source, chat, thread } = parseKey(key);
    const name = chats.get(`${source}:${chat}`);
    return name && `${channel(source)}:${name}${thread ? `~${threads.get(thread) ?? 'thread'}` : ''}`;
  };
  const exact = (key: string) => personAt(key) ?? chatAt(key);
  const text = (value: string) => known ? value.replace(known, (all, source, id) => (source && exact(source + id))
    ?? (short(id) ? all : `${source ? `${channel(source.slice(0, -1))}:` : ''}${byId.get(id)}`)) : value;
  const value = (item: Json): Json => typeof item === 'string' ? (isNamedWork(item) ? item : exact(item) ?? text(item))
    : Array.isArray(item) ? item.map(value)
    : isDict(item) ? Object.fromEntries(Object.entries(item).map(([key, entry]) => [value(key), value(entry)]))
    : item;
  return { text, value, chat: key => chatAt(key) ?? text(key), people, chats };
}

// --- Settings ----------------------------------------------------------------------------------

/** The settings a case runs with: who the agent is and what the lab's access rules say, on one invented channel. */
export function seedConfig(config: Json, ids: IdMap, version: string): { config: Json; people: EvalPerson[]; chats: string[] } {
  const allowed = new Set<string>();
  const operators = new Set<string>();
  const instructions: Json[] = [];
  const on = getEnabledChannels(config);
  for (const [name, entry] of iterChannelConfigs(config)) {
    if (!on.includes(name)) continue;
    for (const [key, id] of ids.people) {
      const user = key.slice(name.length + 1);
      if (!key.startsWith(`${name}:`) || !admitted(config, name, user)) continue;
      allowed.add(id);
      if (list(entry.operators).includes(user)) operators.add(id);
    }
    for (const rule of Array.isArray(entry.instructions) ? entry.instructions : []) {
      if (typeof rule?.text === 'string') instructions.push({ chat_id: ids.chats.get(`${name}:${rule.chat_id}`), text: ids.text(rule.text) });
    }
  }
  // An invented plain member, the one the example case asks as.
  allowed.add('member-1');
  const kept = ['agent_name', 'timezone', 'language', 'chat_commands', ...ACCESS_KEYS].filter(key => config[key] != null);
  const seed: Json = {
    ...Object.fromEntries(kept.map(key => [key, ids.value(config[key])])),
    ...(isDict(config.chat_grants) && { chat_grants: Object.fromEntries(Object.entries(config.chat_grants).map(([chat, rules]) => [ids.chat(chat), ids.value(rules)])) }),
    ...(isDict(config.routes) && { routes: Object.fromEntries(Object.entries<Json>(config.routes).map(([name, route]) => [name, typeof route?.to === 'string' ? { ...route, to: ids.chat(route.to) } : route])) }),
    channels: { [EVAL_CHANNEL]: { allowed_users: [...allowed], operators: [...operators], ...(instructions.length && { instructions }) }, [OFF_CHANNEL]: { enabled: false } },
    _hermit_versions: { hermitd: version },
  };
  const people = [...allowed].map(id => ({ id, operator: operators.has(id),
    groups: Object.keys(seed.groups ?? {}).filter(name => seed.groups[name].includes?.(`${EVAL_CHANNEL}:${id}`)) }));
  return { config: seed, people, chats: [...ids.chats].filter(([key]) => on.includes(parseKey(key).source)).map(([, id]) => id) };
}

/** The same settings for the two example cases: `tool` open to operators only, and an invented operator, `operator-1`. */
export function exampleConfig(seed: Json, tool: string): Json {
  const channel = seed.channels[EVAL_CHANNEL];
  return {
    ...seed,
    chat_commands: { ...seed.chat_commands, [ACCESS_MARK]: 1 },
    grants: { ...seed.grants, [tool]: ['operators'] },
    channels: { ...seed.channels, [EVAL_CHANNEL]: { ...channel, allowed_users: [...channel.allowed_users, 'operator-1'], operators: [...channel.operators, 'operator-1'] } },
  };
}

// --- Instruction files ---------------------------------------------------------------------------

type InstructionFile = { path: string; kind: string; content: string };

// Answers the project's own hooks so none runs, saves the list and drops the prompt before any model call.
// Claude Code reads the event names from the source, so each `on` is written out.
const LISTER = (out: string) => `export const register = on => {
  on('classic.SessionStart', () => ({}));
  on('classic.SessionEnd', () => ({}));
  on('classic.UserPromptSubmit', () => ({}));
  on('classic.InstructionsLoaded', () => ({}));
  on('prompt.context', async ($, e, next) => {
    const result = await next(e);
    await $.fs.write(${JSON.stringify(out)}, JSON.stringify(result.instructionFiles ?? []));
    return result;
  });
  on('prompt.submit', () => ({ drop: 'listed' }));
};
`;

/** A plugin folder whose only content is a mod. */
export function writeMod(dir: string, name: string, description: string, files: Record<string, string>): void {
  writeModFolder(dir, Object.entries({
    '.claude-plugin/plugin.json': JSON.stringify({ name, version: '0.0.0', description }, null, 2) + '\n',
    'hooks/hooks.json': '{ "modules": ["./register.js"] }\n',
    ...files,
  }).map(([path, content]) => ({ path, content })));
}

/**
 * The instruction files Claude Code loads for `projectRoot`, as it lists them itself. An empty config folder, a dead
 * address and an unused key keep it from the account, installed plugins and any model; the flags keep out the project's
 * MCP servers and key helper.
 */
function nativeInstructionFiles(projectRoot: string): InstructionFile[] {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-eval-list-')));
  try {
    const out = path.join(tmp, 'files.json');
    writeMod(path.join(tmp, 'lister'), 'lister', 'Lists instruction files', { 'hooks/register.js': LISTER(out) });
    fs.mkdirSync(path.join(tmp, 'config'));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:CLAUDE|ANTHROPIC_|HERMIT_|EVAL_)/.test(key)));
    const project = readJson(path.join(projectRoot, '.claude/settings.json'));
    const enabledPlugins = Object.fromEntries(Object.keys(project?.enabledPlugins ?? {}).map(id => [id, false]));
    const run = spawnSync('claude', ['-p', 'list', '--setting-sources', 'project', '--strict-mcp-config', '--no-session-persistence',
      '--settings', JSON.stringify({ apiKeyHelper: '', enabledPlugins }), '--plugin-dir', path.join(tmp, 'lister')], {
      cwd: projectRoot, encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...env, CLAUDE_CONFIG_DIR: path.join(tmp, 'config'), ANTHROPIC_API_KEY: 'unused', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' },
    });
    if (run.error && (run.error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('claude_not_found');
    if (!fs.existsSync(out)) throw new Error(`instruction_files_unavailable:${(run.stderr || String(run.error ?? run.status)).trim().split('\n')[0]}`);
    return JSON.parse(fs.readFileSync(out, 'utf8'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const exists = (file: string) => { try { return fs.statSync(file).isFile(); } catch { return false; } };

/** Read `file`, or stop the build with its name. Null when there is no such file. */
export function readInput(projectRoot: string, rel: string): string | null {
  try { return fs.readFileSync(path.join(projectRoot, rel), 'utf8'); } catch (error: any) {
    if (error?.code === 'ENOENT') return null;
    throw new Error(`unreadable:${rel}`);
  }
}

/** The project's instruction files, and the ones a live agent may also read that an eval run does not get. */
export function instructionFiles(projectRoot: string): { files: InstructionFile[]; leftOut: string[] } {
  const rel = (file: string) => path.relative(projectRoot, file);
  // Claude Code leaves out what it cannot read without a word, so look first.
  const rulesDir = path.join(projectRoot, '.claude/rules');
  const rules = fs.existsSync(rulesDir) ? fs.readdirSync(rulesDir, { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.md')).map(name => path.join('.claude/rules', name)) : [];
  const main = ['CLAUDE.md', '.claude/CLAUDE.md'].filter(name => readInput(projectRoot, name) !== null);
  for (const name of [...rules, ...(main.length ? [] : ['AGENTS.md'])]) readInput(projectRoot, name);

  const files = nativeInstructionFiles(projectRoot);
  const listed = new Set(files.map(file => fs.realpathSync(file.path)));
  const leftOut = rules.filter(name => !listed.has(fs.realpathSync(path.join(projectRoot, name))));
  if (exists(path.join(projectRoot, 'CLAUDE.local.md'))) leftOut.push('CLAUDE.local.md');
  for (const file of files) {
    const prose = file.content.replace(/^(```|~~~)[\s\S]*?^\1/gm, '').replace(/`[^`\n]*`/g, '');
    for (const [, name] of prose.matchAll(/(?:^|\s)@((?:\\ |[^\s])+)/g)) {
      const target = path.resolve(path.dirname(file.path), name.replaceAll('\\ ', ' ').replace(/^~(?=\/)/, os.homedir()));
      if (!exists(target) || listed.has(fs.realpathSync(target))) continue;
      const at = rel(target);
      if (at.startsWith('..')) leftOut.push(`@${name}`);
      else readInput(projectRoot, at);
    }
  }
  return { files, leftOut: [...new Set(leftOut)] };
}

/** The mod that gives an eval run the instruction files in Claude Code's own frame and the resident prompt at the end of the system prompt. */
export const agentMod = (files: InstructionFile[], resident: string): Record<string, string> => ({
  'hooks/agent.js': `export const FILES = ${JSON.stringify(files, null, 2)};\nexport const RESIDENT = ${JSON.stringify(resident)};\n`,
  'hooks/register.js': `import { FILES, RESIDENT } from './agent.js';

export const register = on => {
  on('prompt.context', (_$, e, next) => next({ ...e, instructionFiles: [...(e.instructionFiles ?? []), ...FILES] }));
  on('prompt.compose', async (_$, e, next) => {
    const result = await next(e);
    return { ...result, sections: [...result.sections, { id: 'resident', text: RESIDENT, scope: 'session' }] };
  });
};
`,
});
