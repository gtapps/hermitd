#!/usr/bin/env bun
// Folder-shared nightly dream state. Export is read-only outside state/dream*;
// finish only validates and flags; undo alone writes snapshotted targets back.
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { sha256 as hash } from './lib/hash';
import { entryText, isTurnBoundary, isToolResult, toolUseNames, transcriptDirFor, resolvedMemoryDir, pinStateDirOrExit } from './lib/cc-compat';
import { classifySource, isPeerFrame, wakeOwners } from './lib/trigger-source';
import { parseChannelEnvelope } from './lib/channel-envelope';
import { rowAudience } from './lib/channel-auth';
import { getEnabledChannels } from './lib/channel-config';
import { ownedTarget } from './lib/home-chat';
import { writeFileAtomic } from './lib/md-write';
import { appendJsonlLine } from './lib/append-jsonl';
import { isRetiredStub, parseFrontmatter } from './lib/frontmatter';
import { sendOperatorNotice } from './lib/channel-send';
import { loadMessages } from './lib/messages';
import { readSettledConfig, specAt } from './lib/config-read';
import { round4 } from './lib/format';

type Json = any;
interface State { window_start: string; running: { run_dir: string; started_at: string } | null; behind_notified_at?: string;
  /** Topic page → line → when it last changed outside the dream, in ms; 0 once the window has passed that change. */
  lines?: Record<string, Record<string, number>> }
interface Evidence { entry: Json; session: string; agent: string | null; audience: string; prompt?: string }
interface Manifest { memory_dir: string; compiled_dir: string; files: Record<string, string> }
const HOUR = 3_600_000;
// A reminder check retells what some chat asked for, whether its one-shot cron or a person starts it.
const REMINDER_CHECK = /^(?:\/hermitd:later\s+|(?:<command-message>[^<]*<\/command-message>\s*)?<command-name>\/?hermitd:later<\/command-name>\s*<command-args>\s*)(?:check|run)\b/;
/**
 * The audience of a turn no chat message opened. A routine or watch with its own `chat` carries that
 * chat's; one without is the operator's, unless the routine declares `audience: "shared"`. Several
 * audiences in one turn, a reminder check, another session's report and a background notice no
 * launching turn claims are the operator's too. A turn with nothing behind it (terminal, Claude app,
 * headless) is the operator's once a channel is enabled, else shared.
 */
function wakeAudience(config: Json, prompt: string, entry: Json): string {
  const opener = prompt.trim();
  const origin = (entry.attachment ?? entry).origin?.kind;
  if (origin ? origin === 'peer' : isPeerFrame(opener)) return 'operator';
  const owners = wakeOwners(prompt, entry);
  if (!owners) return opener.startsWith('<task-notification') || REMINDER_CHECK.test(opener) || getEnabledChannels(config).length ? 'operator' : 'shared';
  const owned = (entries: Json, id: string): string | null => {
    const chat = ownedTarget(entries, id);
    return chat && rowAudience(config, chat.id, chat.chat_id);
  };
  const declared = (id: string) => config.routines.find((r: Json) => r?.id === id)?.audience === 'shared' ? 'shared' : 'operator';
  const found = new Set([
    ...owners.routines.map(id => owned(config.routines, id) ?? declared(id)),
    ...owners.watches.map(id => owned(config.monitors, id) ?? 'operator'),
  ].filter(audience => audience !== 'shared'));
  return found.size > 1 ? 'operator' : [...found][0] ?? 'shared';
}
// Byte bounds and bytes/4 token accounting are estimates, not model token limits.
export const INPUT_MAX_BYTES = 300_000;
// Cost model before any finished run has measured one, from the 2026-12-01 run priced per
// request: analyzers $2.52 for about 500K evidence tokens, the two organizer passes $0.31.
export const DEFAULT_USD_PER_TOKEN = 5e-6;
export const DEFAULT_ORGANIZER_USD = 0.31;
// A sanity limit beside the budget: three dispatch groups of 20 analyzers.
export const MAX_INPUTS = 60;
const statePath = (dir: string) => path.join(dir, 'state/dream.json');
function readJson(file: string): Json { return JSON.parse(fs.readFileSync(file, 'utf8')); }
// Raw transcript JSON one walk may hold; past it the newest entries wait for the next night.
export const RETAIN_MAX_BYTES = 128 * 1024 * 1024;
const READ_CHUNK = 1024 * 1024;
let readBuffer: Buffer | undefined;
/** Calls `fn` per parsed line, reading in chunks so a large transcript never sits in memory whole. */
function eachJsonLine(file: string, fn: (value: Json, line: string) => void): void {
  let fd: number;
  try { fd = fs.openSync(file, 'r'); } catch (error: any) { if (error.code === 'ENOENT') return; throw error; }
  try {
    const buffer = readBuffer ??= Buffer.alloc(READ_CHUNK);
    const decoder = new StringDecoder('utf8');
    let pending: string[] = [];
    for (let read: number; (read = fs.readSync(fd, buffer, 0, READ_CHUNK, null)) > 0;) {
      const text = decoder.write(buffer.subarray(0, read));
      if (!text.includes('\n')) { pending.push(text); continue; }
      const lines = (pending.join('') + text).split('\n');
      // A writer may still own the last line. Do not consume it before its newline.
      pending = [lines.pop()!];
      for (const line of lines) {
        let value: Json;
        try { value = JSON.parse(line); } catch { continue; }
        fn(value, line);
      }
    }
  } finally { fs.closeSync(fd); }
}
function jsonLines(file: string): Json[] {
  const rows: Json[] = [];
  eachJsonLine(file, row => rows.push(row));
  return rows;
}
function stat(file: string): fs.Stats | null {
  try { return fs.statSync(file); } catch (error: any) { if (error.code === 'ENOENT') return null; throw error; }
}
function names(dir: string): string[] {
  try { return fs.readdirSync(dir); } catch (error: any) { if (error.code === 'ENOENT') return []; throw error; }
}
function state(dir: string, now: number): State {
  try { return readJson(statePath(dir)); }
  catch (error: any) {
    if (error.code !== 'ENOENT') throw error;
    return { window_start: new Date(now - 24 * HOUR).toISOString(), running: null };
  }
}
function saveState(dir: string, value: State): void {
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  writeFileAtomic(statePath(dir), JSON.stringify(value) + '\n', 0o600);
}
function active(value: State, now: number): boolean {
  return !!value.running && now - Date.parse(value.running.started_at) < 2 * HOUR;
}

/**
 * One eligibility walk for export and the zero-token routine gate. Every turn keeps its
 * metadata, but only entries inside [windowStart, runStart) are held. `truncated` means the
 * newest of those were left for a later night to keep the walk within `retainMaxBytes`.
 */
export function eligibleEntries(dir: string, windowStart: string, runStart: string, retainMaxBytes = RETAIN_MAX_BYTES): { entries: Evidence[]; truncated: boolean } {
  const root = transcriptDirFor(path.dirname(dir));
  const config = readSettledConfig(dir);
  const excluded = new Set<string>();
  for (const run of names(path.join(dir, 'state/dream'))) {
    for (const row of jsonLines(path.join(dir, 'state/dream', run, 'agents.jsonl'))) excluded.add(row.agent_id);
  }
  const start = Date.parse(windowStart), end = Date.parse(runStart);
  // A completion notice can land in a later session after a clear, so sessions written a day
  // before the window stay in the walk for the launching turn that carries its audience.
  const keepFrom = start - 24 * HOUR;
  const files: Array<{ session: string; agent: string | null; file: string }> = [];
  let totalBytes = 0;
  for (const name of names(root)) {
    if (!name.endsWith('.jsonl')) continue;
    const session = name.slice(0, -6);
    const group = [{ session, agent: null as string | null, file: path.join(root, name) }];
    const subs = path.join(root, session, 'subagents');
    for (const sub of names(subs)) {
      const match = /^agent-(.+)\.jsonl$/.exec(sub);
      if (match) group.push({ session, agent: match[1], file: path.join(subs, sub) });
    }
    // A session whose files were all last written before the window holds no window entry.
    const stats = group.map(member => stat(member.file));
    if (!stats.some(s => s && s.mtimeMs >= keepFrom)) continue;
    files.push(...group);
    for (const s of stats) totalBytes += s?.size ?? 0;
  }
  type Turn = { agent: string | null; entries: Evidence[]; sizes: Array<[number, number]>; audience: string; dropped: boolean; launches: string[]; notice?: string };
  /** Holds window entries before `cutoff`, sizes the rest, and returns the turns that survive exclusion. */
  const walk = (cutoff: number) => {
    const turns: Turn[] = [];
    const parents = new Map<string, Turn>();
    const dropped = new Set(excluded);
    for (const file of files) {
      let turn: Turn | undefined;
      eachJsonLine(file.file, (entry, line) => {
        // A compaction summary retells every chat, and its turns are exported on their own; the turn it interrupts goes on.
        if (entry.isCompactSummary) return;
        const queued = entry.attachment?.type === 'queued_command' ? entry.attachment.prompt : undefined;
        const prompt = typeof queued === 'string' ? queued : isTurnBoundary(entry) ? entryText(entry) : undefined;
        if (prompt !== undefined) {
          const source = classifySource(prompt);
          const ids = [...prompt.matchAll(/\[hermit-routine:([A-Za-z0-9._:-]+)\]/g)].map(m => m[1]);
          const envelope = parseChannelEnvelope(prompt, config);
          // Another session can post text shaped like a chat message, so the recorded sender decides first.
          const audience = envelope && (entry.attachment ?? entry).origin?.kind !== 'peer' ? rowAudience(config, envelope.sourceKey, envelope.chatId) : wakeAudience(config, prompt, entry);
          // A background agent's completion notice or handed-back report opens a turn with no envelope; it belongs to the launching turn.
          const notice = /^<task-notification>\s*<task-id>([^<\s]+)<\/task-id>/.exec(prompt)?.[1]
            ?? (entry.attachment ?? entry).origin?.senderTaskId;
          turn = { agent: file.agent, entries: [], sizes: [], audience, dropped: source === 'heartbeat' || (source.startsWith('routine:') && ids.includes('hermitd:dream')), launches: [], notice };
          turns.push(turn);
        }
        const ts = Date.parse(entry.timestamp);
        if (turn && ts >= start && ts < end) {
          if (ts >= cutoff) turn.sizes.push([ts, Buffer.byteLength(line)]);
          else if (prompt !== undefined) turn.entries.push({ entry, session: file.session, agent: file.agent, audience: turn.audience, prompt });
          else turn.entries.push({ entry, session: file.session, agent: file.agent, audience: turn.audience });
        }
        const result = entry.toolUseResult;
        // Synchronous Agent results carry agentId too; link both so audience and exclusion inherit.
        if (turn && typeof result?.agentId === 'string') {
          turn.launches.push(result.agentId);
          parents.set(result.agentId, turn);
        }
      });
    }
    const isDropped = (turn: Turn) => turn.dropped
      || !!(turn.agent && dropped.has(turn.agent)) || !!(turn.notice && dropped.has(turn.notice));
    // A dropped parent may launch a subagent which launches another. Reach a fixed point.
    let changed = true;
    while (changed) {
      changed = false;
      for (const turn of turns) {
        if (!isDropped(turn)) continue;
        for (const id of turn.launches) if (!dropped.has(id)) { dropped.add(id); changed = true; }
      }
    }
    function inheritedAudience(turn: Turn, seen = new Set<string>()): string {
      const id = turn.notice && parents.has(turn.notice) ? turn.notice : turn.agent;
      if (!id || seen.has(id) || !parents.has(id)) return turn.audience;
      seen.add(id);
      return inheritedAudience(parents.get(id)!, seen);
    }
    return turns.filter(turn => !isDropped(turn)).map(turn => ({ turn, audience: inheritedAudience(turn) }));
  };
  // Past the retention bound, a sizing walk holds nothing; then the oldest eligible entries are
  // held and the newest left for later. Dropped turns never count, so they cannot stall the window.
  let cutoff = end;
  if (totalBytes > retainMaxBytes) {
    const sizes = walk(start).flatMap(kept => kept.turn.sizes).sort((a, b) => a[0] - b[0]);
    let kept = 0;
    for (const [ts, bytes] of sizes) {
      // The oldest timestamp always stays, so one oversized entry cannot hold the window forever.
      if (kept + bytes > retainMaxBytes && ts > sizes[0][0]) { cutoff = ts; break; }
      kept += bytes;
    }
  }
  const entries = walk(cutoff).flatMap(({ turn, audience }) => turn.entries.map(e => ({ ...e, audience })))
    .sort((a, b) => Date.parse(a.entry.timestamp) - Date.parse(b.entry.timestamp));
  return { entries, truncated: cutoff < end };
}

function within(file: string, dir: string): boolean {
  const relative = path.relative(dir, file);
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}
function protectedPath(value: unknown, memory: string, compiled: string): boolean {
  if (typeof value !== 'string') return false;
  const file = path.resolve(path.dirname(compiled), '..', value);
  return within(file, memory) || within(file, compiled);
}
function omitted(name: string): string { return `(memory content omitted: ${name})`; }
function render(e: Evidence, memory: string, compiled: string, tools: Map<string, { name: string; omit: boolean }>): string {
  const entry = e.entry;
  let out = `SESSION ${e.session}\n`;
  if (e.agent) out += `=== sub-thread ${e.agent}: ${entry.agentType ?? 'agent'} ===\n`;
  // Repeat the audience on continuations, including chunks beginning mid-turn.
  out += `AUDIENCE: ${e.audience}\n`;
  if (e.prompt !== undefined) return out + `USER: ${e.prompt}\n`;
  const attachment = entry.attachment;
  if (attachment && ['edited_text_file', 'file'].includes(attachment.type)) {
    const file = attachment.filename ?? attachment.filePath ?? attachment.file_path ?? attachment.path;
    return out + (protectedPath(file, memory, compiled) ? omitted(path.basename(file)) : JSON.stringify(attachment)) + '\n';
  }
  const content = entry.message?.content;
  if (typeof content === 'string') return out + `${entry.type === 'assistant' ? 'AGENT' : 'USER'}: ${content}\n`;
  if (!Array.isArray(content)) return '';
  const calls = new Map(toolUseNames(entry).map(t => [t.id, t.name]));
  for (const block of content) {
    if (block.type === 'tool_use') {
      const name = calls.get(block.id) ?? block.name;
      const input = block.input ?? {};
      const file = input.file_path ?? input.path;
      const omit = (['Read', 'Grep', 'Glob', 'Write', 'Edit'].includes(name) && protectedPath(file, memory, compiled))
        || (name === 'Skill' && /^hermitd:recall(?:\s|$)/.test(input.skill ?? ''))
        || (name === 'Bash' && /(?:hermitd:recall|hermitd-run\s+recall)/.test(input.command ?? ''));
      tools.set(block.id, { name, omit });
      out += `TOOL CALL ${name}: ${omit ? omitted(typeof file === 'string' ? path.basename(file) : 'hermitd:recall') : JSON.stringify(input)}\n`;
    } else if (block.type === 'tool_result' && isToolResult(entry)) {
      const tool = tools.get(block.tool_use_id);
      out += `TOOL RESULT (${tool?.name ?? 'unknown'}): ${tool?.omit ? omitted(tool.name) : typeof block.content === 'string' ? block.content : JSON.stringify(block.content)}\n`;
    } else if (block.type === 'text') out += `${entry.type === 'assistant' ? 'AGENT' : 'USER'}: ${block.text}\n`;
  }
  return out;
}
function targetFiles(memory: string, compiled: string): Record<string, string> {
  const files: Record<string, string> = {};
  function collect(dir: string, prefix: string): void {
    for (const name of names(dir)) {
      const file = path.join(dir, name), key = `${prefix}/${name}`;
      const stat = fs.lstatSync(file);
      // Links are read-only to the dream: dream-fence denies writes through them, so they stay out of the snapshot.
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory() && prefix.startsWith('memory')) collect(file, key);
      else if (stat.isFile() && (prefix.startsWith('memory') || /^topic-.*\.md$/.test(name))) files[key] = hash(fs.readFileSync(file));
    }
  }
  collect(memory, 'memory'); collect(compiled, 'compiled');
  return files;
}
function target(manifest: Manifest, key: string): string {
  return path.join(key.startsWith('memory/') ? manifest.memory_dir : manifest.compiled_dir, key.slice(key.indexOf('/') + 1));
}
interface Change { file: string; kind: 'changed' | 'created' | 'removed'; before: string | null; after: string | null }
function changesFor(manifest: Manifest): Change[] {
  const current = targetFiles(manifest.memory_dir, manifest.compiled_dir);
  return [...new Set([...Object.keys(manifest.files), ...Object.keys(current)])].flatMap(file => {
    const before = manifest.files[file] ?? null, after = current[file] ?? null;
    return before === after ? [] : [{ file, before, after, kind: before === null ? 'created' as const : after === null ? 'removed' as const : 'changed' as const }];
  });
}
function facts(text: string): string[] {
  const body = text.replace(/^---[^]*?\n---(?:\n|$)/, '');
  return body.split('\n').map(line => line.trim().replace(/\s+/g, ' ')).filter(line => line && !line.startsWith('MOVED TO '));
}
/**
 * The lines of a topic page that state something, each after the heading it stands under, so the same value in two
 * sections is two lines. Rules are left out, and the frontmatter gives only its summary.
 */
export function pageLines(text: string): string[] {
  const summary = parseFrontmatter(text)?.summary, lines = summary ? [`\nsummary: ${summary}`] : [];
  let heading = '';
  for (const line of facts(text)) {
    if (line.startsWith('#')) heading = line;
    else if (/[\p{L}\p{N}]/u.test(line)) lines.push(`${heading}\n${line}`);
  }
  return lines;
}
/**
 * Marks the lines changed outside the dream, which dream-fence keeps the workers from undoing. A line stays marked
 * until the window passes its change: until then a run may still read the older value in the evidence. A line not
 * seen before takes the page's modification time, or none when a worker of the closing `run` wrote it.
 */
function markLines(value: State, compiled: string, run?: string): void {
  const written = new Set(run ? jsonLines(path.join(run, 'written.jsonl')).flatMap(row => row.lines.map((line: string) => `${row.page}\n${line}`)) : []);
  const marked: NonNullable<State['lines']> = {};
  for (const key of Object.keys(targetFiles('', compiled))) {
    const name = path.basename(key), file = path.join(compiled, name), changed = fs.statSync(file).mtimeMs;
    marked[name] = Object.fromEntries(pageLines(fs.readFileSync(file, 'utf8')).map(line => {
      const at = value.lines?.[name]?.[line] ?? (written.has(`${name}\n${line}`) ? 0 : changed);
      return [line, at >= Date.parse(value.window_start) ? at : 0];
    }));
  }
  value.lines = marked;
}
// A provenance swap or a fold of repeated run sections rewrites lines without losing a fact, so
// the loss check reads lines without headings, list markers, session ids or dates.
const FACT_NOISE = /^(?:[-*+]|\d+\.) |\(session [^)]*\)|\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}(?=[,\s]+\d{4}-\d{2}-\d{2})|\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}[^\s)]*)?/gi;
function factKeys(text: string): string[] {
  return facts(text).filter(line => !line.startsWith('#'))
    .map(line => line.replace(FACT_NOISE, '').replace(/\s+/g, ' ').trim().toLowerCase()).filter(Boolean);
}
const WORDS = new Intl.Segmenter(undefined, { granularity: 'word' });
function words(line: string): Set<string> {
  return new Set([...WORDS.segment(line)].filter(part => part.isWordLike).map(part => part.segment));
}
/**
 * The lines no written line rewords. A rewording keeps every number and most of the words, and one written line
 * accounts for one old line, matched so that the order of the lines does not matter.
 */
function unmatched(lines: string[], written: string[]): string[] {
  const now = written.map(words), taken = new Map<number, number[]>();
  const fits = lines.map(line => {
    const old = [...words(line)];
    return now.flatMap((has, at) => old.every(word => has.has(word) || !/^[\p{N}.,]+$/u.test(word)) && old.filter(word => has.has(word)).length > old.length / 2 ? [at] : []);
  });
  const place = (at: number[], seen: Set<number>): boolean => at.some(slot => {
    if (seen.has(slot)) return false;
    seen.add(slot);
    const other = taken.get(slot);
    if (other && !place(other, seen)) return false;
    taken.set(slot, at);
    return true;
  });
  return lines.filter((_, i) => !place(fits[i], new Set()));
}
function validation(run: string, manifest: Manifest, changes: Change[]): string[] {
  const failures: string[] = [];
  const before = new Map(Object.keys(manifest.files).map(key => [key, fs.readFileSync(path.join(run, 'before', key), 'utf8')]));
  const current = new Map(Object.keys(targetFiles(manifest.memory_dir, manifest.compiled_dir)).map(key => [key, fs.readFileSync(target(manifest, key), 'utf8')]));
  const oldFacts = new Set([...before.values()].flatMap(factKeys));
  const allFacts = new Set([...current.values()].flatMap(factKeys));
  // A fold keeps a restated line inside the line it folded into; a short line would match by accident.
  const corpus = [...allFacts].join('\n');
  const gone = [...oldFacts].filter(line => !allFacts.has(line)), folded = gone.filter(line => line.length >= 20 && corpus.includes(line));
  const written = [...allFacts].filter(line => !oldFacts.has(line) && !folded.some(old => line.includes(old)));
  const lost = unmatched(gone.filter(line => !folded.includes(line)), written);
  if (oldFacts.size && lost.length / oldFacts.size > 0.25) failures.push('fact_loss');
  for (const change of changes) {
    if (path.basename(change.file).startsWith('feedback_role_')) failures.push('role_file');
  }
  const index = before.get('memory/MEMORY.md') ?? '';
  const newIndex = current.get('memory/MEMORY.md') ?? '';
  if (index.split('\n').some(line => /\[role [^\]]+\]/.test(line) && !newIndex.split('\n').includes(line))) failures.push('role_index');
  for (const [key, text] of before) {
    if (!key.startsWith('compiled/')) continue;
    const fm = parseFrontmatter(text);
    const after = current.get(key);
    const afterFm = after === undefined ? null : parseFrontmatter(after);
    // A retired stub is exactly `MOVED TO [[slug]]` with no frontmatter. An unlabelled page is the
    // operator's until the operator labels it, so gaining a label is a change too.
    const retired = after !== undefined && isRetiredStub(after);
    if (!retired && (fm?.audience ?? null) !== (afterFm?.audience ?? null)) failures.push('audience');
    const tags = fm?.tags;
    if (Array.isArray(tags) && tags.includes('foundational')) {
      const kept = new Set(facts(after ?? ''));
      if (after === undefined || facts(text).some(line => !kept.has(line))) failures.push('foundational');
    }
  }
  return [...new Set(failures)];
}
function retainRuns(dir: string): void {
  const root = path.join(dir, 'state/dream');
  const runs = names(root).filter(name => fs.lstatSync(path.join(root, name)).isDirectory()).sort().reverse();
  for (const run of runs.slice(7)) fs.rmSync(path.join(root, run), { recursive: true });
}
function closeRun(dir: string, value: State, result: Json, abandoned = false): Json {
  const run = value.running!.run_dir;
  const manifest: Manifest = readJson(path.join(run, 'manifest.json'));
  const changes = changesFor(manifest);
  writeFileAtomic(path.join(run, 'changes.json'), JSON.stringify(changes) + '\n', 0o600);
  const failures = abandoned ? [] : validation(run, manifest, changes);
  const exported = readJson(path.join(run, 'export.json'));
  const stops = jsonLines(path.join(run, 'agents.jsonl'));
  // Each row holds its agent's whole transcript so far, so the last row per agent counts.
  const costs = new Map<string, { type: string; usd: number }>();
  for (const row of stops) if (typeof row.total_cost_usd === 'number') costs.set(row.agent_id, { type: row.agent_type, usd: row.total_cost_usd });
  const sum = (type?: string) => round4([...costs.values()].filter(c => !type || c.type === type).reduce((a, c) => a + c.usd, 0));
  const total_cost_usd = sum(), analyzer_cost_usd = sum('hermitd:dream-analyzer');
  const count = (type: string) => new Set(stops.filter(row => row.agent_type === type).map(row => row.agent_id)).size;
  const complete = count('hermitd:dream-analyzer') === exported.inputs.length && count('hermitd:dream-organizer') === 2;
  const status = abandoned ? 'abandoned' : failures.length ? 'flagged' : complete ? 'complete' : 'partial';
  // Changes stay in place either way; a failed check only tells the operator undo is available.
  // Notice delivery owns its own fallback to Findings.
  const messages = () => loadMessages(dir, readSettledConfig(dir).language);
  if (failures.length) void sendOperatorNotice(dir, { client: messages().t('dream_flagged'), kind: 'maintenance', routine: 'hermitd:dream' }).catch(() => {});
  if (complete && !abandoned) value.window_start = exported.window_end;
  // Evidence still waiting after a week means the budget cannot keep up; say so once.
  // Only a run that advanced the window to the end of the evidence has caught up.
  if (complete && !abandoned && !exported.pending) delete value.behind_notified_at;
  // Only the budget is the operator's to raise, so only its limit earns the notice.
  else if (exported.over_budget && !value.behind_notified_at && Date.parse(value.running!.started_at) - Date.parse(value.window_start) > 7 * 24 * HOUR) {
    value.behind_notified_at = new Date().toISOString();
    // It names a budget and a config key, so it goes where the lab sends technical detail.
    void sendOperatorNotice(dir, { maintainer: { text: messages().t('dream_behind') }, routine: 'hermitd:dream' }).catch(() => {});
  }
  const digest = { at: new Date().toISOString(), run_dir: run, status, changes: changes.length, failures, complete,
    est_tokens: exported.est_tokens, total_cost_usd, analyzer_cost_usd, result };
  fs.rmSync(path.join(run, 'inputs'), { recursive: true, force: true });
  writeFileAtomic(path.join(run, 'finished.json'), JSON.stringify(digest) + '\n', 0o600);
  appendJsonlLine(path.join(dir, 'state/dream-log.jsonl'), JSON.stringify(digest));
  // An abandoned run closes the next night, after a day of other edits, so its record settles nothing.
  markLines(value, manifest.compiled_dir, abandoned ? undefined : run);
  value.running = null;
  saveState(dir, value);
  retainRuns(dir);
  return digest;
}
export function finishDream(dir: string, result: Json): Json {
  const value = state(dir, Date.now());
  if (!value.running) return { status: 'noop' };
  return closeRun(dir, value, result);
}
export function undoDream(dir: string): Json {
  const root = path.join(dir, 'state/dream');
  // Undo the newest closed run that changed something, abandoned runs included.
  const run = names(root).sort().reverse().map(name => path.join(root, name)).find(run => {
    try { return readJson(path.join(run, 'changes.json')).length > 0; }
    catch (error: any) { if (error.code === 'ENOENT') return false; throw error; }
  });
  if (!run) return { status: 'empty', restored: [], conflicts: [] };
  const manifest: Manifest = readJson(path.join(run, 'manifest.json'));
  const changes: Change[] = readJson(path.join(run, 'changes.json'));
  const restored: string[] = [], conflicts: string[] = [];
  for (const change of changes) {
    const file = target(manifest, change.file);
    let current: string | null;
    try { current = hash(fs.readFileSync(file)); } catch (error: any) { if (error.code !== 'ENOENT') throw error; current = null; }
    if (current !== change.after) { conflicts.push(change.file); continue; }
    if (change.before === null) fs.unlinkSync(file);
    else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.copyFileSync(path.join(run, 'before', change.file), file);
    }
    restored.push(change.file);
  }
  return { status: 'undone', restored, conflicts };
}

/**
 * Analyzer USD per evidence token and the organizers' fixed cost per run, from the last
 * finished runs that measured them, else the defaults. Organizers cost about the same
 * however little evidence a night has, so they stay out of the per-token rate.
 */
function costModel(dir: string): { rate: number; fixed: number } {
  const runs = jsonLines(path.join(dir, 'state/dream-log.jsonl'))
    .filter(row => row.complete && row.analyzer_cost_usd > 0 && row.est_tokens > 0).slice(-7);
  if (!runs.length) return { rate: DEFAULT_USD_PER_TOKEN, fixed: DEFAULT_ORGANIZER_USD };
  const total = (pick: (row: Json) => number) => runs.reduce((sum, row) => sum + pick(row), 0);
  return {
    rate: total(row => row.analyzer_cost_usd) / total(row => row.est_tokens),
    fixed: Math.max(0, total(row => (row.total_cost_usd ?? 0) - row.analyzer_cost_usd)) / runs.length,
  };
}

export function exportDream(dir: string, now = Date.now()): Json {
  const value = state(dir, now);
  if (active(value, now)) return { status: 'skipped', reason: 'run_in_progress' };
  if (value.running) closeRun(dir, value, {}, true);
  const memory = resolvedMemoryDir(dir);
  if (!memory) return { status: 'skipped', reason: 'memory_dir_unresolved' };
  const started = new Date(now).toISOString();
  // validate-config rejects a null or non-positive budget; a hand edit falls back to the default.
  const configured = readSettledConfig(dir).knowledge.dream_max_budget_usd;
  const max_budget_usd = configured > 0 ? configured : (specAt('knowledge.dream_max_budget_usd') as { def: number }).def;
  const { rate, fixed } = costModel(dir);
  const { entries, truncated } = eligibleEntries(dir, value.window_start, started);
  if (!entries.length) return { status: 'empty' };
  const compiled = path.join(dir, 'compiled');
  const files = targetFiles(memory, compiled);
  const run = path.join(dir, 'state/dream', started);
  fs.mkdirSync(path.join(run, 'inputs'), { recursive: true, mode: 0o700 });
  const manifest: Manifest = { memory_dir: memory, compiled_dir: compiled, files };
  for (const key of Object.keys(manifest.files)) {
    const before = path.join(run, 'before', key);
    fs.mkdirSync(path.dirname(before), { recursive: true, mode: 0o700 });
    fs.copyFileSync(target(manifest, key), before);
    fs.chmodSync(before, 0o600);
  }
  writeFileAtomic(path.join(run, 'manifest.json'), JSON.stringify(manifest) + '\n', 0o600);
  const inputs: string[] = [];
  let chunk = '', chunkBytes = 0, total = 0, windowEnd = value.window_start, pending = false, limited = false;
  const flush = () => {
    if (!chunk) return;
    const file = path.join(run, 'inputs', `${inputs.length + 1}.txt`);
    fs.writeFileSync(file, chunk, { mode: 0o600 });
    inputs.push(file); chunk = ''; chunkBytes = 0;
  };
  const tools = new Map<string, { name: string; omit: boolean }>();
  for (const entry of entries) {
    const text = render(entry, memory, compiled, tools);
    const byteLength = Buffer.byteLength(text);
    // The first entry always exports, so one oversized entry cannot hold the window forever.
    if (total && fixed + (total + byteLength) / 4 * rate > max_budget_usd) { pending = true; break; }
    // The input limit holds evidence back without the budget being the cause.
    if (total && inputs.length >= MAX_INPUTS - 1 && chunk && chunkBytes + byteLength > INPUT_MAX_BYTES) { limited = true; break; }
    // Start a fresh input at an entry boundary; split only an entry larger than one input,
    // on codepoint boundaries, repeating its header so every input opens with an audience.
    if (chunk && chunkBytes + byteLength > INPUT_MAX_BYTES) flush();
    const head = text.slice(0, text.indexOf('\n', text.indexOf('\nAUDIENCE: ') + 1) + 1);
    for (const character of text) {
      const size = Buffer.byteLength(character);
      if (chunkBytes + size > INPUT_MAX_BYTES) { flush(); chunk = head; chunkBytes = Buffer.byteLength(head); }
      chunk += character; chunkBytes += size;
    }
    total += byteLength;
    windowEnd = entry.entry.timestamp;
  }
  flush();
  // Without pending work every entry at windowEnd was exported; start after it so the
  // gate does not wake again on the same boundary entry.
  // A truncated walk held every eligible entry before its cutoff, so the same holds there.
  if (!pending && !limited && windowEnd !== value.window_start) windowEnd = new Date(Date.parse(windowEnd) + 1).toISOString();
  const over_budget = pending;
  pending ||= limited || truncated;
  const est_tokens = Math.ceil(total / 4);
  writeFileAtomic(path.join(run, 'export.json'), JSON.stringify({ window_end: windowEnd, inputs, pending, over_budget, est_tokens }) + '\n', 0o600);
  markLines(value, compiled);
  value.running = { run_dir: run, started_at: started };
  saveState(dir, value);
  return { status: 'ready', run_dir: run, inputs, memory_dir: memory, compiled_dir: compiled, est_tokens,
    estimated_cost_usd: round4(fixed + est_tokens * rate), max_budget_usd, pending };
}

export function dreamGate(dir: string, now = Date.now()): 'SKIP' | 'WAKE' | 'WAIT' {
  const value = state(dir, now);
  if (active(value, now) || !resolvedMemoryDir(dir)) return 'SKIP';
  let action: Json;
  try { action = readJson(path.join(dir, 'state/last-operator-action.json')); }
  catch (error: any) { if (error.code !== 'ENOENT') throw error; }
  if (action?.at && now - Date.parse(action.at) < 2 * HOUR) return 'WAIT';
  return eligibleEntries(dir, value.window_start, new Date(now).toISOString()).entries.length ? 'WAKE' : 'SKIP';
}

if (import.meta.main) {
  const [verb, requested] = process.argv.slice(2);
  const dir = pinStateDirOrExit(requested);
  if (verb === 'gate') console.log(dreamGate(dir));
  else if (verb === 'export') console.log(JSON.stringify(exportDream(dir)));
  else if (verb === 'finish' && process.argv.includes('--result-stdin')) console.log(JSON.stringify(finishDream(dir, JSON.parse(await Bun.stdin.text()))));
  else if (verb === 'undo') console.log(JSON.stringify(undoDream(dir)));
  else { console.log(JSON.stringify({ error: 'usage:dream.ts gate|export|finish --result-stdin|undo <hermitDir>' })); process.exitCode = 1; }
}
