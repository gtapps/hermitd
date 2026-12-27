import { sha256 } from './hash';
import { PROTECTED_FILES } from './settings/protected-files';

export const CHANGELOG_HEADER = /^## \[(\d+\.\d+\.\d+|Unreleased)\]/;
export const SCRIPT_VERBS: ReadonlySet<string> = new Set([
  'settings-edit', 'state-tmp-sweep', 'manifest-seed', 'messages', 'task', 'script-save', 'mod-install',
  'instructions-rename', 'backup',
]);

// Runtime state and managed templates have separate ownership and lifetimes.
export const OPERATOR_OWNED_FILES = [
  ...PROTECTED_FILES.filter(file => !file.startsWith('state/')).map(file => `.hermit/${file}`),
  '.hermit/INSTRUCTIONS.md', '.hermit/OPERATOR.md', '.hermit/HEARTBEAT.md', '.hermit/knowledge-schema.md',
  '.hermit/skills/**', '.claude/skills/**', '.claude/commands/**', '.claude/agents/**', '.claude/rules/**',
  'docker-entrypoint.hermit-local.sh', 'docker-build.hermit-local.sh',
  '.hermit/docker/dnsmasq.hermit-local.conf', 'docker-compose.override.yml',
] as const;

export interface UpgradeStep {
  id: string;
  plugin: string;
  version: string;
  kind: 'script' | 'prose' | 'marker';
  text: string;
  hash: string;
  touches: string[];
  /** Written before the step grammar: prose records operator edits without a scope check. */
  legacy_scope?: true;
  marker?: 'leftover_check' | 'operator_action';
  tagged_script?: true;
  run?: string;
  verify?: string;
}

interface Line { text: string; fenced: boolean }

function linesWithFences(text: string): Line[] {
  let open: string | null = null;
  return text.split('\n').map(text => {
    const fence = text.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (open) {
      if (fence && fence[1][0] === open[0] && fence[1].length >= open.length && !fence[2].trim()) open = null;
      return { text, fenced: true };
    }
    if (fence) open = fence[1];
    return { text, fenced: !!fence };
  });
}

export function changelogEntries(changelog: string): { version: string; text: string }[] {
  const entries: { version: string; lines: string[] }[] = [];
  let active: typeof entries[number] | undefined;
  for (const { text, fenced } of linesWithFences(changelog)) {
    const match = fenced ? null : text.match(CHANGELOG_HEADER);
    if (match) {
      active = { version: match[1], lines: [] };
      entries.push(active);
    }
    active?.lines.push(text);
  }
  return entries.map(({ version, lines }) => ({ version, text: lines.join('\n').trimEnd() }));
}

const ITEM = /^(?:\d+[.)]|[-+*])\s+/;
const MARKERS = new Map([
  ['**Leftover check:**', 'leftover_check'],
  ['**Operator action required:**', 'operator_action'],
] as const);

function itemMarker(text: string): UpgradeStep['marker'] {
  for (const [prefix, kind] of MARKERS) if (text.startsWith(prefix)) return kind;
}

export function parseSteps(plugin: string, version: string, entryText: string): UpgradeStep[] {
  const steps: UpgradeStep[] = [];
  let section = false;
  let lines: Line[] = [];
  let marker: UpgradeStep['marker'];
  let tagged = false;

  function commit(): void {
    while (lines.length && !lines[0].text.trim()) lines.shift();
    while (lines.length && !lines.at(-1)?.text.trim()) lines.pop();
    if (!lines.length) return;
    const text = lines.map(line => line.text).join('\n');
    const directives = lines.filter(line => !line.fenced).map(line => line.text.trim());
    const read = (key: string) => directives.find(line => line.startsWith(key + ':'))?.slice(key.length + 1).trim();
    const run = tagged ? read('run') : undefined;
    const verify = tagged ? read('verify') : undefined;
    const touches = [...new Set(directives.filter(line => line.startsWith('touches:'))
      .flatMap(line => [...line.slice('touches:'.length).matchAll(/`([^`]+)`|([^\s,]+)/g)].map(g => g[1] ?? g[2])))];
    steps.push({
      id: `${plugin}@${version}#${steps.length + 1}`, plugin, version, text,
      hash: sha256(text.replace(/\s+/g, ' ').trim()),
      kind: marker ? 'marker' : tagged && plugin === 'hermitd' && run && verify ? 'script' : 'prose',
      touches, ...(marker ? { marker } : {}), ...(tagged ? { tagged_script: true, run, verify } : {}),
    });
    lines = [];
    marker = undefined;
    tagged = false;
  }

  for (const line of linesWithFences(entryText)) {
    if (!line.fenced && /^#{1,3}\s/.test(line.text)) {
      if (section && (marker || tagged)) commit();
      section = /^### Upgrade Instructions\s*$/.test(line.text);
      continue;
    }
    if (!section) continue;
    if (!line.fenced && /^(?:Run `[^\n]*hermit-evolve[^\n]*`\.?(?: The evolve skill handles:)?|Run the evolve skill\.|The evolve skill handles:)\s*$/i.test(line.text)) continue;
    if (!line.fenced) {
      const item = line.text.match(ITEM);
      const body = item ? line.text.slice(item[0].length) : line.text;
      const nextMarker = itemMarker(body);
      const nextTagged = /^\[script\](?:\s|$)/.test(body);
      if (nextMarker || nextTagged || (item && (marker || tagged))) commit();
      if (nextMarker) marker = nextMarker;
      if (nextTagged) tagged = true;
    }
    lines.push(line);
  }
  commit();
  // An entry with no touches: or [script] item predates the grammar, so its prose declares no scope.
  if (!steps.some(step => step.touches.length || step.tagged_script)) {
    for (const step of steps) if (step.kind === 'prose') step.legacy_scope = true;
  }
  return steps;
}

/** Understand quoted argv, with no shell expansion, operators, pipes or redirects. */
export function stepArgv(command: string): string[] {
  const argv: string[] = [];
  let word = '';
  let started = false;
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (const char of command) {
    if (escaped) {
      word += char;
      escaped = false;
    } else if (char === '\\' && quote !== "'") {
      escaped = true;
      started = true;
    } else if (quote) {
      if (char === quote) quote = null;
      else word += char;
    } else if (char === "'" || char === '"') {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) argv.push(word);
      word = '';
      started = false;
    } else {
      if (/[;&|<>`]/.test(char)) throw new Error('invalid_script_argv');
      word += char;
      started = true;
    }
  }
  if (quote || escaped) throw new Error('invalid_script_argv');
  if (started) argv.push(word);
  if (!argv.length || !SCRIPT_VERBS.has(argv[0])) throw new Error('script_verb_not_allowed');
  return argv;
}
