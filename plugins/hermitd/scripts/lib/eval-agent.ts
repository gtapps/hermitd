// The lab's own agent as a plugin for `claude plugin eval`: its instruction files, resident
// prompt and access settings, as they are. Used by scripts/eval-workspace.ts, which
// writes the result; nothing here changes the project.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ACCESS_KEYS, ACCESS_MARK } from './access';
import { getEnabledChannels, isDict, iterChannelConfigs } from './channel-config';
import { formatFor } from './channel-format';
import { readJson } from './cli';
import { parseFrontmatter } from './frontmatter';
import { outputStyleFor, renderVoice, resolvePersistedStyle } from './voice';

type Json = any;

export const EVAL_CHANNEL = 'evalchannel';
type EvalPerson = { id: string; operator: boolean; groups: string[] };

// --- Settings ----------------------------------------------------------------------------------

/** What a case may see of a channel: who is let in, how its messages look, and which of its chats are shared, private or quiet. No token, folder or script. */
const CHANNEL_KEYS = ['enabled', 'plugin', 'marketplace', 'format', 'attributes', 'bot_user_id', 'bot_username', 'allowed_users', 'operators', 'instructions',
  'shared_chats', 'isolate_chats', 'unsearchable_chats', 'passive_chats'];
const pick = (from: Json, keys: readonly string[]): Json => Object.fromEntries(keys.filter(key => from[key] != null).map(key => [key, from[key]]));

/** The settings a case runs with: who the agent is and what the lab's access rules say, as the lab wrote them. */
export function seedConfig(config: Json, version: string): Json {
  return {
    ...pick(config, ['agent_name', 'timezone', 'language', 'chat_commands', ...ACCESS_KEYS]),
    // The startup text tells the agent how to deliver a page.
    ...(isDict(config.artifacts) && { artifacts: pick(config.artifacts, ['delivery', 'backend']) }),
    channels: Object.fromEntries([...iterChannelConfigs(config)].map(([name, entry]) => [name, pick(entry, CHANNEL_KEYS)])),
    _hermit_versions: { hermitd: version },
  };
}

/**
 * The same settings with invented people on a channel of their own: an operator, a plain member and one person for each
 * of the lab's groups. `tool` is open to operators only.
 */
export function exampleConfig(seed: Json, tool: string): { config: Json; people: EvalPerson[] } {
  if (seed.channels[EVAL_CHANNEL]) throw new Error(`channel_name_taken:${EVAL_CHANNEL}`);
  const groups = Object.entries<Json>(isDict(seed.groups) ? seed.groups : {}).filter(([, people]) => Array.isArray(people));
  const people = [
    { id: 'operator-1', operator: true, groups: [] },
    { id: 'member-1', operator: false, groups: [] },
    ...groups.map(([name]) => ({ id: `group-${name}`, operator: false, groups: [name] })),
  ];
  // One channel can only take a format all of the lab's share.
  const formats = new Set(getEnabledChannels(seed).map(name => formatFor(seed, name)));
  const [format] = formats;
  const config = {
    ...seed,
    chat_commands: { ...seed.chat_commands, [ACCESS_MARK]: 1 },
    ...(groups.length && { groups: { ...seed.groups, ...Object.fromEntries(groups.map(([name, members]) => [name, [...members, `${EVAL_CHANNEL}:group-${name}`]])) } }),
    grants: { ...seed.grants, [tool]: ['operators'] },
    channels: { ...seed.channels, [EVAL_CHANNEL]: { ...(formats.size === 1 && format && { format }), allowed_users: people.map(person => person.id), operators: ['operator-1'] } },
  };
  return { config, people };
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
