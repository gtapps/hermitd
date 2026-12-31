// The lab's own agent as a plugin for `claude plugin eval`: its instruction files, resident
// prompt and access settings, with invented ids for its people and chats. Used by
// scripts/eval-workspace.ts, which writes the result; nothing here changes the project.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ACCESS_KEYS, ACCESS_MARK, admitted, isNamedWork } from './access';
import { isBashRule } from './bash-rules';
import { getEnabledChannels, isDict, iterChannelConfigs } from './channel-config';
import { formatFor } from './channel-format';
import { readJson } from './cli';
import { parseKey } from './conversation-key';
import { parseFrontmatter } from './frontmatter';
import { escapeRegExp } from './md-write';
import { outputStyleFor, renderVoice, resolvePersistedStyle } from './voice';

type Json = any;

export const EVAL_CHANNEL = 'evalchannel';
/** Stands in for every channel the lab switched off or removed, so what is there stays out of reach. */
const OFF_CHANNEL = 'evalchannel-off';
type EvalPerson = { id: string; operator: boolean; groups: string[] };

// --- Invented ids ------------------------------------------------------------------------------

/** A letter or digit of a script that puts spaces between words. Where none do, an id can touch the text around it. */
const LETTER = /[[\p{L}\p{M}\p{N}]--[\p{sc=Han}\p{sc=Hira}\p{sc=Kana}\p{sc=Hang}\p{sc=Thai}\p{sc=Laoo}\p{sc=Khmr}\p{sc=Mymr}]]/v.source;

/** Text without spaces or quotes, with brackets that close, up to four deep. */
const PATTERN_TEXT = [1, 2, 3].reduce(inner => String.raw`(?:[^\s"'\x60\(\)]|\(${inner}*\))`, String.raw`[^\s"'\x60\(\)]`);
/**
 * Where a tool is named, kept as written: with another name, the rule or hook for it would no longer apply. That is a whole
 * `matcher` value, and any name or pattern from `mcp__` on. Brackets belong to a pattern right after `__`, when
 * they hold one, as in `mcp__erp__get_(a|b)`, or when it goes on after them; in `mcp__erp__send(a)` they hold what the tool is given.
 */
const TOOL = [
  String.raw`["']?matcher["']?\s*:\s*(?:"(?:[^"\\\n]|\\.)*"|'[^'\n]*'|[^\s"',]+)`,
  String.raw`[mM][cC][pP]__(?:\{\d*,\d*\}|[\w.*+?^$\\\{\}\-\[\]]|(?:(?<=__)|(?=\([^\s\)]*(?:[\|?*+\[\\]|\)[\w?*+\{])))\(${PATTERN_TEXT}*\))+`,
].map(form => `(?<!${LETTER})${form}`).join('|');

type IdMap = {
  /** `text` with every known id replaced where it stands as a whole word. */
  text: (text: string) => string;
  /** The same for an access setting. People and chats are always `<channel>:<id>` there, so every other word is a name and stays. */
  setting: (value: Json) => Json;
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
  const ids = [...byId.keys()].filter(id => id).sort((a, b) => b.length - a.length);
  const known = ids.length ? new RegExp(`${TOOL}|(?<!${LETTER})((?:${[...sources].map(escapeRegExp).join('|')}):)?(${ids.map(escapeRegExp).join('|')})(?!${LETTER})`, 'gv') : null;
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
  const text = (value: string) => known ? value.replace(known, (all, source, id) => !id ? all : (source && exact(source + id))
    ?? `${source ? `${channel(source.slice(0, -1))}:` : ''}${byId.get(id)}`) : value;
  const setting = (item: Json): Json => typeof item === 'string' ? (isNamedWork(item) ? item : exact(item) ?? item)
    : Array.isArray(item) ? item.map(setting)
    // A command is written with the invented id in the copied skills, and as it is by someone who knows it, so its rule covers both.
    : isDict(item) ? Object.fromEntries(Object.entries(item).flatMap(([key, entry]) => (isBashRule(key) ? [`Bash(${text(key.slice(5, -1))})`, key] : [key]).map(name => [name, setting(entry)])))
    : item;
  return { text, setting, chat: key => chatAt(key) ?? text(key), people, chats };
}

// --- Settings ----------------------------------------------------------------------------------

/** The settings a case runs with: who the agent is and what the lab's access rules say, on one invented channel. */
export function seedConfig(config: Json, ids: IdMap, version: string): { config: Json; people: EvalPerson[]; chats: string[]; leftOut: string[] } {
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
  // There is one channel here, so it can only take a format all of the lab's share.
  const formats = [...new Set(on.map(name => formatFor(config, name)))];
  // An invented plain member, the one the example case asks as.
  allowed.add('member-1');
  const kept = ['agent_name', 'timezone', 'language', 'chat_commands', ...ACCESS_KEYS].filter(key => config[key] != null);
  const seed: Json = {
    ...Object.fromEntries(kept.map(key => [key, ids.setting(config[key])])),
    ...(isDict(config.chat_grants) && { chat_grants: Object.fromEntries(Object.entries(config.chat_grants).map(([chat, rules]) => [ids.chat(chat), ids.setting(rules)])) }),
    ...(isDict(config.routes) && { routes: Object.fromEntries(Object.entries<Json>(config.routes).map(([name, route]) => [name, typeof route?.to === 'string' ? { ...route, to: ids.chat(route.to) } : route])) }),
    // The startup text tells the agent how to deliver a page and how to format a message.
    ...(isDict(config.artifacts) && { artifacts: { delivery: config.artifacts.delivery, backend: config.artifacts.backend } }),
    channels: { [EVAL_CHANNEL]: { ...(formats.length === 1 && formats[0] && { format: formats[0] }), allowed_users: [...allowed], operators: [...operators], ...(instructions.length && { instructions }) }, [OFF_CHANNEL]: { enabled: false } },
    _hermit_versions: { hermitd: version },
  };
  const people = [...allowed].map(id => ({ id, operator: operators.has(id),
    groups: Object.keys(seed.groups ?? {}).filter(name => seed.groups[name].includes?.(`${EVAL_CHANNEL}:${id}`)) }));
  return { config: seed, people, chats: [...ids.chats].filter(([key]) => on.includes(parseKey(key).source)).map(([, id]) => id),
    leftOut: formats.length > 1 ? ['message format (your channels use different ones)'] : [] };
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

type InstructionFile = { path: string; type: string; content: string };

/** A file's frontmatter, at its very start. */
const HEAD = /^---\r?\n([\s\S]*?)(?<=\n)---[ \t]*(?:\r?\n|$)/;
const body = (text: string) => text.replace(HEAD, '').trim();

/** A code fence: closed by at least as many of the same mark, or open to the end. */
const FENCE = '^ {0,3}(`{3,}(?!`)|~{3,}(?!~))[^\\n]*\\n[\\s\\S]*?(?:^ {0,3}\\1[`~]*[ \\t]*\\r?$|(?![\\s\\S]))';

/** What Claude Code itself leaves out of an instruction file: frontmatter, and comments that start a line outside a code fence (one indented under a list item stays). */
const rendered = (text: string) => body(text)
  .replace(new RegExp(`${FENCE}|^<!--[\\s\\S]*?-->[ \\t]*\\r?\\n?`, 'gm'), (all, fence) => fence ? all : '').trim();

/**
 * The paths of the instruction files Claude Code loads for `projectRoot`, from its own `/context` report. That command
 * needs no model; an empty config folder, a dead address and an unused key keep it from the account and any network,
 * and the flags keep out the project's hooks, plugins, MCP servers and key helper. `minimum` is a version range.
 *
 * The report leaves files out without a word, so one of ours goes in: when it is missing, the list cannot be trusted.
 */
function nativeInstructionFiles(projectRoot: string, minimum: string): { path: string; type: string }[] {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-eval-list-')));
  try {
    const marker = path.join(tmp, 'CLAUDE.md');
    fs.writeFileSync(marker, 'marker\n');
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:CLAUDE|ANTHROPIC_|HERMIT_|EVAL_)/.test(key)));
    const project = readJson(path.join(projectRoot, '.claude/settings.json'));
    const enabledPlugins = Object.fromEntries(Object.keys(project?.enabledPlugins ?? {}).map(id => [id, false]));
    const run = spawnSync('claude', ['-p', '/context', '--output-format', 'stream-json', '--verbose', '--setting-sources', 'user,project', '--strict-mcp-config',
      '--no-session-persistence', '--settings', JSON.stringify({ disableAllHooks: true, apiKeyHelper: '', enabledPlugins })], {
      cwd: projectRoot, encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...env, CLAUDE_CONFIG_DIR: tmp, ANTHROPIC_API_KEY: 'unused', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' },
    });
    if (run.error && (run.error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('claude_not_found');
    const events: Json[] = (run.stdout ?? '').split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
    const version = events.find(event => event?.claude_code_version)?.claude_code_version;
    if (version && !Bun.semver.satisfies(version, minimum)) throw new Error(`claude_too_old:${version}, eval-workspace needs ${minimum}`);
    const files: Json = events.find(event => event?.context_usage)?.context_usage.memory_files;
    if (run.status !== 0 || !Array.isArray(files)) throw new Error(`instruction_files_unavailable:${(run.stderr || String(run.error ?? (run.status ? `claude exited with ${run.status}` : 'no file list in the /context report'))).trim().split('\n')[0]}`);
    if (!files.some(file => file.path === marker)) throw new Error('instruction_files_off:the project settings keep Claude Code from loading CLAUDE.md files');
    return files.filter(file => file.path !== marker);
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
export function instructionFiles(projectRoot: string, minimum: string): { files: InstructionFile[]; leftOut: string[] } {
  const rel = (file: string) => path.relative(projectRoot, file);
  // Claude Code leaves out what it cannot read without a word, so look first.
  const rulesDir = path.join(projectRoot, '.claude/rules');
  const rules = fs.existsSync(rulesDir) ? fs.readdirSync(rulesDir, { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.md')).map(name => path.join('.claude/rules', name)) : [];
  const main = ['CLAUDE.md', '.claude/CLAUDE.md'].filter(name => readInput(projectRoot, name) !== null);
  // `AGENTS.md` next to a `CLAUDE.md` is not read by a live agent either.
  const own = [...rules, ...(main.length ? main : ['AGENTS.md'])].filter(name => readInput(projectRoot, name) !== null);

  const files = nativeInstructionFiles(projectRoot, minimum).map(file => ({ ...file, content: rendered(readInput(projectRoot, rel(file.path)) ?? '') }));
  const listed = new Set(files.map(file => fs.realpathSync(file.path)));
  const leftOut = own.filter(name => !listed.has(fs.realpathSync(path.join(projectRoot, name))));
  if (exists(path.join(projectRoot, 'CLAUDE.local.md'))) leftOut.push('CLAUDE.local.md');
  for (const file of files) {
    const prose = file.content.replace(new RegExp(FENCE, 'gm'), '').replace(/`[^`\n]*`/g, '');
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

// --- Output style ----------------------------------------------------------------------------------

/** The output style a live agent speaks in: hermitd's `voice`, else the one the settings pick. `text` is null for one that is not in the project, such as Claude Code's own. */
export function labStyle(projectRoot: string, config: Json): { name: string; text: string | null } | null {
  const name = outputStyleFor(config.voice) ?? resolvePersistedStyle(projectRoot).value;
  if (name === null || name.toLowerCase() === 'default') return null;
  if (config.voice?.style === 'custom') return { name, text: renderVoice(String(config.voice.prose ?? '').trim()) };
  const dir = path.join(projectRoot, '.claude/output-styles');
  const file = fs.existsSync(dir) ? fs.readdirSync(dir).filter(entry => entry.endsWith('.md'))
    .map(entry => ({ entry, text: readInput(projectRoot, path.join('.claude/output-styles', entry)) ?? '' }))
    .find(({ entry, text }) => (parseFrontmatter(text)?.name ?? path.basename(entry, '.md')) === name) : undefined;
  return { name, text: file?.text ?? null };
}

const flag = (text: string, key: string) => new RegExp(`^["']?${key}["']?\\s*:\\s*["']?true`, 'mi').test(HEAD.exec(text)?.[1] ?? '');
export const forcesStyle = (text: string): boolean => flag(text, 'force-for-plugin');

/**
 * The output style that carries the lab's own style, the resident prompt and the instruction files into an eval run.
 * Claude Code's guard skips a plugin's prompt hooks on a computer with managed settings, without a word; a style still
 * arrives. A forced style replaces the project's own, so that one goes in first. The opening sentence is Claude Code's.
 */
export const agentStyle = (style: string | null, resident: string, files: InstructionFile[]): string => [
  `---\nname: agent\ndescription: The agent under test\nforce-for-plugin: true\nkeep-coding-instructions: ${style === null || flag(style, 'keep-coding-instructions')}\n---`,
  ...(style === null ? [] : [body(style)]),
  resident,
  ...(files.length ? ['Codebase and user instructions are shown below. Be sure to adhere to these instructions. IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written.'] : []),
  ...files.map(file => `Contents of ${file.path}${file.type === 'Project' ? ' (project instructions, checked into the codebase)' : ''}:\n\n${file.content}`),
].join('\n\n') + '\n';
