import { afterAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { freshDirFactory } from './helpers/workdir';
import { PT, writePtMessages } from './helpers/pt-messages';
import { transcriptDirFor, memoryDirFor } from '../scripts/lib/cc-compat';
import { eligibleEntries, exportDream, undoDream, INPUT_MAX_BYTES, MAX_INPUTS, DEFAULT_USD_PER_TOKEN, DEFAULT_ORGANIZER_USD } from '../scripts/dream';

const { freshDir, cleanup } = freshDirFactory('dream-');
afterAll(cleanup);
const now = Date.parse('2026-11-08T01:00:00Z');
const at = (n = 0) => new Date(now - 10_000 + n).toISOString();
// The fixture budget buys this much rendered evidence at the default rate.
const NIGHT_BYTES = 2_000_000;
const budgetFor = (bytes: number, rate = DEFAULT_USD_PER_TOKEN, fixed = DEFAULT_ORGANIZER_USD) => fixed + bytes / 4 * rate;
const user = (text: string, n = 0) => ({ type: 'user', timestamp: at(n), message: { content: text } });
const agent = (text: string, n = 1) => ({ type: 'assistant', timestamp: at(n), message: { content: text } });
function fixture() {
  const root = freshDir(), dir = path.join(root, '.hermit'), config = path.join(root, 'cc');
  const memory = memoryDirFor(root, config), transcripts = transcriptDirFor(root, config);
  // An explicit project git root isolates the fixture from /tmp ancestors.
  fs.mkdirSync(path.join(root, '.git'));
  fs.mkdirSync(memory, { recursive: true });
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'compiled'));
  // Explicit empty settings avoid sandbox EACCES for absent configuration paths.
  for (const file of [path.join(config, 'settings.json'), path.join(root, '.claude/settings.json'),
    path.join(root, '.claude/settings.local.json'), path.join(dir, 'claude-settings.json')]) {
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, '{}');
  }
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ channels: { discord: { shared_chats: [42] } }, knowledge: { dream_max_budget_usd: budgetFor(NIGHT_BYTES) } }));
  const write = (name: string, text: string) => { const file = path.join(transcripts, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  const lines = (name: string, entries: any[]) => write(name, entries.map(e => JSON.stringify(e)).join('\n') + '\n');
  const execute = (fn: () => any) => {
    const prev = process.env.CLAUDE_CONFIG_DIR, project = process.env.CLAUDE_CODE_PROJECT_DIR_NAME;
    process.env.CLAUDE_CONFIG_DIR = config; delete process.env.CLAUDE_CODE_PROJECT_DIR_NAME;
    try { return fn(); } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
      if (project === undefined) delete process.env.CLAUDE_CODE_PROJECT_DIR_NAME; else process.env.CLAUDE_CODE_PROJECT_DIR_NAME = project;
    }
  };
  const run = () => execute(() => exportDream(dir, now));
  const readState = () => JSON.parse(fs.readFileSync(path.join(dir, 'state/dream.json'), 'utf8'));
  const text = (out: any) => out.inputs.map((p: string) => fs.readFileSync(p, 'utf8')).join('');
  return { root, dir, config, memory, transcripts, write, lines, run, execute, readState, text };
}

describe('dream export', () => {
  test('snapshot hashes, default audience, permissions and partial last line', () => {
    const f = fixture();
    fs.writeFileSync(path.join(f.memory, 'MEMORY.md'), 'Original');
    fs.writeFileSync(path.join(f.dir, 'compiled/topic-a.md'), 'Topic');
    fs.writeFileSync(path.join(f.dir, 'compiled/other.md'), 'Other');
    f.write('one.jsonl', JSON.stringify(user('hello')) + '\n' + JSON.stringify(agent('answer')) + '\n' + JSON.stringify(user('partial')));
    const out = f.run(); expect(out.status).toBe('ready');
    expect(f.text(out)).toContain('AUDIENCE: operator\nUSER: hello');
    expect(f.text(out)).not.toContain('partial');
    const manifest = JSON.parse(fs.readFileSync(path.join(out.run_dir, 'manifest.json'), 'utf8'));
    expect(manifest.files['memory/MEMORY.md']).toBe(createHash('sha256').update('Original').digest('hex'));
    expect(Object.keys(manifest.files)).toEqual(['memory/MEMORY.md', 'compiled/topic-a.md']);
    expect(fs.statSync(out.inputs[0]).mode & 0o777).toBe(0o600);
    expect(f.run()).toEqual({ status: 'skipped', reason: 'run_in_progress' });
  });
  test('a wake is exported for its chat, else the operator, else every chat when its routine says so', () => {
    const f = fixture();
    const config = JSON.parse(fs.readFileSync(path.join(f.dir, 'config.json'), 'utf8'));
    fs.writeFileSync(path.join(f.dir, 'config.json'), JSON.stringify({ ...config, routines: [
      { id: 'hr', skill: 'x', chat: 'discord:7' }, { id: 'sales', skill: 'x', chat: 'discord:8' },
      { id: 'news', skill: 'x', chat: 'discord:42' }, { id: 'plain', skill: 'x' },
      { id: 'open', skill: 'x', audience: 'shared' }, { id: 'both', skill: 'x', chat: 'discord:7', audience: 'shared' },
    ], monitors: [{ id: 'inbox', chat: 'discord:7' }, { id: 'disk' }] }));
    const fires = [['hr'], ['news'], ['plain'], ['hr', 'plain'], ['hr', 'sales'],
      ['open'], ['open', 'hr'], ['open', 'plain'], ['both'], ['deleted']];
    f.lines('one.jsonl', fires.map((ids, i) => user(`ROUTINE_DUE ${ids.map(id => `[hermit-routine:${id}]`).join(' ')} fire${i}`, i)));
    const lost = (origin: object, n: number) => ({ ...user('<command-message>hermitd:hermit-routines</command-message>\n<command-name>/hermitd:hermit-routines</command-name>\n<command-args>lost hr@m api</command-args>', n), ...origin });
    f.lines('two.jsonl', [lost({ origin: { kind: 'plugin', name: 'hermitd' } }, 10), lost({}, 11), user('Why did [hermit-routine:hr] fail?', 12)]);
    const audiences = (session: string) => f.execute(() => eligibleEntries(f.dir, at(-1), new Date(now).toISOString())).entries
      .filter((row: any) => row.session === session).map((row: any) => row.audience);
    expect(audiences('one')).toEqual(['discord:7', 'shared', 'operator', 'operator', 'operator',
      'shared', 'discord:7', 'operator', 'discord:7', 'operator']);
    // A recovery run is that routine's turn; a typed copy or a quoted marker is not.
    expect(audiences('two')).toEqual(['discord:7', 'operator', 'operator']);
    f.lines('three.jsonl', ['inbox', 'disk', 'gone', 'team:inbox'].map((id, i) =>
      user(`<task-notification>\n<task-id>m</task-id>\n<event>WATCH_EVENT [hermit-watch:${id}] x</event>\n</task-notification>`, 20 + i)));
    expect(audiences('three')).toEqual(['discord:7', 'operator', 'operator', 'operator']);
  });
  test('reminder checks and reports from other sessions are the operator\'s; typed and headless prompts are too once a channel is enabled', () => {
    const f = fixture();
    const human = { origin: { kind: 'human' } };
    const command = (args: string) => `<command-message>hermitd:later</command-message>\n<command-name>/hermitd:later</command-name>\n<command-args>${args}</command-args>`;
    f.lines('one.jsonl', [
      user('/hermitd:later check L-1'), user(command('check L-1'), 1), user(command('run'), 2),
      user('Another Claude session sent a message:\n<cross-session-message from="x">report</cross-session-message>', 3),
      user('Message from @helper:\n[hermit-routine:open] report', 3),
      { ...user('A report with no frame', 3), origin: { kind: 'peer', from: 'helper' } },
      { ...user('Message from @Sam needs translation', 4), ...human },
      { ...user('From the terminal or the Claude app', 4), ...human }, user('From a headless run', 5),
      { ...user(command('list'), 6), ...human }, user('Why did /hermitd:later check L-1 fail?', 7),
      user('<channel source="discord">no chat id</channel>', 8),
    ]);
    for (const [discord, typed] of [[{}, 'operator'], [undefined, 'shared'], [{ enabled: false }, 'shared']] as const) {
      fs.writeFileSync(path.join(f.dir, 'config.json'), JSON.stringify({ channels: { discord } }));
      const rows = f.execute(() => eligibleEntries(f.dir, at(-1), new Date(now).toISOString())).entries;
      expect(rows.map((row: any) => row.audience)).toEqual([...Array(6).fill('operator'), ...Array(6).fill(typed)]);
    }
  });
  test('a background notice stays shared only when a shared turn launched it', () => {
    const f = fixture();
    fs.writeFileSync(path.join(f.dir, 'config.json'), JSON.stringify({ channels: {} }));
    const notice = (id: string, n: number) => user(`<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n<result>done</result>\n</task-notification>`, n);
    f.lines('one.jsonl', [user('typed'), { ...agent('launch', 1), toolUseResult: { status: 'async_launched', agentId: 'p' } },
      notice('p', 2), notice('unlinked', 3), agent('relayed', 4)]);
    const rows = f.execute(() => eligibleEntries(f.dir, at(-1), new Date(now).toISOString())).entries;
    expect(rows.map((row: any) => row.audience)).toEqual(['shared', 'shared', 'shared', 'operator', 'operator']);
  });
  test('a report shaped like a chat message is filed by its recorded sender', () => {
    const f = fixture();
    const text = '<channel source="discord" chat_id="42">report</channel>';
    const peer = { kind: 'peer', from: 'helper' };
    f.lines('one.jsonl', [{ ...user(text), origin: peer },
      { type: 'attachment', timestamp: at(1), attachment: { type: 'queued_command', prompt: text, origin: peer } },
      { ...user(text, 2), origin: { kind: 'channel', server: 'plugin:discord:discord' } }, user(text, 3)]);
    const rows = f.execute(() => eligibleEntries(f.dir, at(-1), new Date(now).toISOString())).entries;
    expect(rows.map((row: any) => row.audience)).toEqual(['operator', 'operator', 'shared', 'shared']);
  });
  test('a handed-back report takes the launching turn audience and a dream worker\'s is dropped', () => {
    const f = fixture();
    const launch = (id: string, n: number) => ({ ...agent('launch', n), toolUseResult: { status: 'async_launched', agentId: id } });
    const text = (id: string) => `Another Claude session sent a message:\n<agent-message from="${id}">report-${id}</agent-message>`;
    const origin = (id: string) => ({ kind: 'peer', from: id, senderTaskId: id, handback: true });
    f.lines('one.jsonl', [user('<channel source="discord" chat_id="99">private</channel>'), launch('p', 1),
      user('[hermit-routine:hermitd:dream] Run dream', 2), launch('d', 3),
      { ...user(text('p'), 4), origin: origin('p') },
      { type: 'attachment', timestamp: at(5), attachment: { type: 'queued_command', prompt: text('p'), origin: origin('p') } },
      { ...user(text('d'), 6), origin: origin('d') }, agent('dream-status', 7)]);
    const out = f.text(f.run());
    expect(out.match(/AUDIENCE: discord:99\nUSER: Another/g)).toHaveLength(2);
    expect(out).not.toContain('AUDIENCE: shared'); expect(out).not.toContain('report-d'); expect(out).not.toContain('dream-status');
  });
  test('a compaction summary is not exported and the turn it interrupts keeps its audience', () => {
    const f = fixture();
    f.lines('one.jsonl', [user('<channel source="discord" chat_id="99">ask</channel>'), agent('before', 1),
      { ...user('This session is being continued. Summary: retold', 2), isCompactSummary: true },
      agent('after', 3), user('typed', 4)]);
    const text = f.text(f.run());
    expect(text).not.toContain('retold');
    expect(text).toContain('AUDIENCE: discord:99\nAGENT: after'); expect(text).toContain('AUDIENCE: operator\nUSER: typed');
  });
  test('abandoned lock closes without restoring and undo can still revert it', () => {
    const f = fixture(); fs.writeFileSync(path.join(f.memory, 'fact.md'), 'before');
    f.lines('one.jsonl', [user('hello')]); const first = f.run();
    fs.writeFileSync(path.join(f.memory, 'fact.md'), 'after');
    const state = f.readState(); state.running.started_at = new Date(now - 3 * 3_600_000).toISOString();
    fs.writeFileSync(path.join(f.dir, 'state/dream.json'), JSON.stringify(state));
    // A later start gives the second run its own directory, as consecutive nights do.
    expect(f.execute(() => exportDream(f.dir, now + 1000)).status).toBe('ready');
    expect(fs.readFileSync(path.join(f.memory, 'fact.md'), 'utf8')).toBe('after');
    expect(fs.readFileSync(path.join(f.dir, 'state/dream-log.jsonl'), 'utf8')).toContain('abandoned');
    expect(f.execute(() => undoDream(f.dir)).restored).toEqual(['memory/fact.md']);
    expect(fs.readFileSync(path.join(f.memory, 'fact.md'), 'utf8')).toBe('before');
    expect(first.run_dir).toBeDefined();
  });
  test('unresolved memory and heartbeat-only windows', () => {
    const f = fixture(); fs.writeFileSync(path.join(f.config, 'settings.json'), '{"autoMemoryDirectory":"/srv/custom"}');
    expect(f.run()).toEqual({ status: 'skipped', reason: 'memory_dir_unresolved' });
    fs.writeFileSync(path.join(f.config, 'settings.json'), '{}');
    f.lines('one.jsonl', [user('HEARTBEAT_EVALUATE'), agent('heartbeat result')]);
    expect(f.run()).toEqual({ status: 'empty' });
  });
  test('dream co-fire and recursively launched agents are excluded', () => {
    const f = fixture();
    const launch = (id: string, n: number) => ({ ...agent('launch', n), toolUseResult: { status: 'async_launched', agentId: id } });
    f.lines('one.jsonl', [user('ROUTINE_DUE [hermit-routine:other] [hermit-routine:hermitd:dream]'), launch('a', 1), user('keep', 8)]);
    f.lines('one/subagents/agent-a.jsonl', [user('hidden-a'), launch('b', 2)]);
    f.lines('one/subagents/agent-b.jsonl', [user('hidden-b')]);
    f.lines('one/subagents/agent-c.jsonl', [user('hidden-c')]);
    const old = path.join(f.dir, 'state/dream/old'); fs.mkdirSync(old, { recursive: true });
    fs.writeFileSync(path.join(old, 'agents.jsonl'), '{"agent_id":"c"}\n');
    const out = f.run(); expect(f.text(out)).toContain('keep'); expect(f.text(out)).not.toContain('hidden');
  });
  test('single dream turns are excluded and queued commands open turns with channel audiences', () => {
    const f = fixture();
    f.lines('one.jsonl', [user('[hermit-routine:hermitd:dream] Run dream'), agent('discard'),
      { type: 'attachment', timestamp: at(2), attachment: { type: 'queued_command', prompt: '<channel source="discord" chat_id="42">shared</channel>' } },
      agent('shared answer', 3), user('<channel source="discord" chat_id="99">private</channel>', 4)]);
    const text = f.text(f.run()); expect(text).not.toContain('discard');
    expect(text).toContain('AUDIENCE: shared\nUSER: <channel'); expect(text).toContain('AUDIENCE: discord:99');
  });
  test('all recalled-memory surfaces are omitted', () => {
    const f = fixture(); const entries: any[] = [user('start')];
    for (const [i, name] of ['Read', 'Grep', 'Glob', 'Write', 'Edit', 'Skill'].entries()) {
      entries.push({ type: 'assistant', timestamp: at(i * 2 + 1), message: { content: [{ type: 'tool_use', id: String(i), name,
        input: name === 'Skill' ? { skill: 'hermitd:recall' } : { file_path: path.join(f.memory, 'fact.md'), path: f.memory, content: 'secret-write' } }] } });
      entries.push({ type: 'user', timestamp: at(i * 2 + 2), message: { content: [{ type: 'tool_result', tool_use_id: String(i), content: 'secret-result' }] } });
    }
    for (const [i, type] of ['file', 'edited_text_file'].entries()) entries.push({ type: 'attachment', timestamp: at(20 + i), attachment: { type, filename: path.join(f.dir, 'compiled/topic-a.md'), content: 'secret-attachment' } });
    f.lines('one.jsonl', entries); const text = f.text(f.run());
    expect(text).toContain('(memory content omitted:'); expect(text).not.toContain('secret-');
    expect(text).toContain('TOOL RESULT (Read):');
  });
  test('oversized transcripts split and the night ceiling keeps the last exported timestamp', () => {
    const f = fixture();
    const entries = [user('start')];
    for (let i = 0; i < 10; i++) entries.push(agent('x'.repeat(270_000), i + 1));
    f.lines('one.jsonl', entries); const out = f.run();
    expect(out.inputs.length).toBeGreaterThan(1); expect(out.pending).toBe(true);
    const sizes = out.inputs.map((file: string) => fs.statSync(file).size);
    expect(sizes.every((size: number) => size <= INPUT_MAX_BYTES)).toBe(true);
    expect(sizes.reduce((a: number, b: number) => a + b, 0)).toBeLessThanOrEqual(NIGHT_BYTES);
    const exported = JSON.parse(fs.readFileSync(path.join(out.run_dir, 'export.json'), 'utf8'));
    expect(exported.window_end).toBe(at(7));
  });
  test('completion notices take the launching turn audience and dream notices are dropped', () => {
    const f = fixture();
    const launch = (id: string, n: number) => ({ ...agent('launch', n), toolUseResult: { status: 'async_launched', agentId: id } });
    const notice = (id: string, body: string, n: number) => ({ ...user(`<task-notification>\n<task-id>${id}</task-id>\n<result>${body}</result>\n</task-notification>`, n), origin: { kind: 'task-notification' } });
    f.lines('one.jsonl', [user('<channel source="discord" chat_id="99">private</channel>'), launch('p', 1),
      user('[hermit-routine:hermitd:dream] Run dream', 2), launch('d', 3),
      notice('p', 'private-result', 4), agent('relayed', 5), notice('d', 'dream-result', 6), agent('dream-status', 7)]);
    const text = f.text(f.run());
    expect(text).toContain('AUDIENCE: discord:99\nUSER: <task-notification>');
    expect(text).toContain('private-result'); expect(text).not.toContain('AUDIENCE: shared');
    expect(text).not.toContain('dream-result'); expect(text).not.toContain('dream-status');
  });
  test('synchronous launches inherit the private audience and one oversized entry still exports', () => {
    const f = fixture();
    f.lines('one.jsonl', [user('<channel source="discord" chat_id="99">private</channel>'),
      { ...agent('launched', 1), toolUseResult: { status: 'completed', agentId: 's' } }]);
    f.lines('one/subagents/agent-s.jsonl', [user('sub task', 2), agent('y'.repeat(NIGHT_BYTES + 10), 3)]);
    const out = f.run(); const text = f.text(out);
    expect(text).toContain('AUDIENCE: discord:99\nUSER: sub task');
    expect(text).not.toContain('AUDIENCE: shared');
    for (const file of out.inputs) expect(fs.readFileSync(file, 'utf8')).toMatch(/^SESSION one\n(?:=== .*\n)?AUDIENCE: discord:99\n/);
    expect(out.pending).toBe(true);
    const g = fixture(); g.lines('one.jsonl', [user('z'.repeat(NIGHT_BYTES + 10), 3)]);
    const big = g.run(); expect(big.pending).toBe(false); expect(big.inputs.length).toBeGreaterThan(1);
    for (const file of big.inputs) expect(fs.readFileSync(file, 'utf8')).toMatch(/^SESSION one\nAUDIENCE: operator\n/);
  });
  test('sessions last written well before the window are skipped unless a subagent file is recent', () => {
    const f = fixture(); const old = new Date(now - 72 * 3_600_000);
    f.lines('stale.jsonl', [user('stale-main')]);
    fs.utimesSync(path.join(f.transcripts, 'stale.jsonl'), old, old);
    expect(f.run()).toEqual({ status: 'empty' });
    f.lines('live.jsonl', [user('live-main')]); f.lines('live/subagents/agent-s.jsonl', [user('live-sub', 2)]);
    fs.utimesSync(path.join(f.transcripts, 'live.jsonl'), old, old);
    const text = f.text(f.run()); expect(text).toContain('live-main'); expect(text).toContain('live-sub');
    expect(text).not.toContain('stale-main');
  });
  test('chunked reads keep long lines, split characters and the audience of a turn opened before the window', () => {
    const f = fixture();
    // Land a multibyte character across the 1 MiB read boundary, then a line longer than one read.
    const prefix = JSON.stringify(user('<channel source="discord" chat_id="99">private</channel>', -48 * 3_600_000)) + '\n';
    const head = JSON.stringify(agent('', 1)).length - 3; // bytes before the content text
    const filler = 'a'.repeat(1024 * 1024 - Buffer.byteLength(prefix) - head - 1);
    f.write('one.jsonl', prefix + JSON.stringify(agent(filler + 'é-split', 1)) + '\n' + JSON.stringify(agent('unterminated', 3)));
    const text = f.text(f.run());
    expect(text).toContain('é-split'); expect(text).not.toContain('unterminated');
    expect(text).not.toContain('AUDIENCE: shared'); expect(text).toContain('AUDIENCE: discord:99');
    expect(text).not.toContain('USER: <channel');
    const g = fixture(); g.lines('one.jsonl', [user('b'.repeat(2 * 1024 * 1024) + '-long')]);
    expect(g.text(g.run())).toContain('-long');
  });
  test('the retention bound keeps the oldest window entries and leaves the rest pending', () => {
    const f = fixture();
    f.lines('one.jsonl', [user('first'), agent('second ' + 'x'.repeat(400), 1), agent('third', 2)]);
    const start = new Date(now - 24 * 3_600_000).toISOString(), end = new Date(now).toISOString();
    const walk = f.execute(() => eligibleEntries(f.dir, start, end, 300));
    expect(walk.truncated).toBe(true);
    expect(walk.entries.map((e: any) => e.entry.timestamp)).toEqual([at(0)]);
    expect(f.execute(() => eligibleEntries(f.dir, start, end)).truncated).toBe(false);
    const g = fixture();
    g.lines('one.jsonl', [user('HEARTBEAT_EVALUATE'), agent('heartbeat ' + 'x'.repeat(400), 1), user('kept', 2), agent('later', 3)]);
    const skipped = g.execute(() => eligibleEntries(g.dir, start, end, 300));
    expect(skipped.entries.map((e: any) => e.entry.timestamp)).toEqual([at(2), at(3)]);
  });
  const budget = (f: ReturnType<typeof fixture>, usd: number) => fs.writeFileSync(path.join(f.dir, 'config.json'), JSON.stringify({ knowledge: { dream_max_budget_usd: usd } }));
  const exportedBytes = (out: any) => out.inputs.reduce((sum: number, file: string) => sum + fs.statSync(file).size, 0);
  test('the nightly budget and the measured rate of finished runs bound one export', () => {
    const entries = () => [user('start'), ...Array.from({ length: 10 }, (_, i) => agent('x'.repeat(100_000), i + 1))];
    const f = fixture(); budget(f, budgetFor(600_000)); f.lines('one.jsonl', entries());
    const out = f.run();
    expect(out.max_budget_usd).toBe(budgetFor(600_000)); expect(out.pending).toBe(true);
    expect(exportedBytes(out)).toBeLessThanOrEqual(600_000); expect(exportedBytes(out)).toBeGreaterThan(400_000);
    expect(out.estimated_cost_usd).toBeCloseTo(DEFAULT_ORGANIZER_USD + out.est_tokens * DEFAULT_USD_PER_TOKEN, 3);
    // A finished run measured twice the default analyzer rate with the default organizer
    // cost on top, which stays out of the rate; an unfinished one is ignored.
    const g = fixture(); budget(g, budgetFor(600_000)); g.lines('one.jsonl', entries());
    const analyzer_cost_usd = 2_000_000 * DEFAULT_USD_PER_TOKEN;
    fs.writeFileSync(path.join(g.dir, 'state/dream-log.jsonl'), [
      { complete: true, est_tokens: 1_000_000, analyzer_cost_usd, total_cost_usd: analyzer_cost_usd + DEFAULT_ORGANIZER_USD },
      { complete: false, est_tokens: 1, analyzer_cost_usd: 100, total_cost_usd: 100 },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    const slow = g.run();
    expect(exportedBytes(slow)).toBeLessThanOrEqual(300_000); expect(exportedBytes(slow)).toBeGreaterThan(150_000);
  });
  test('the input limit holds evidence back without blaming the budget', () => {
    const f = fixture(); budget(f, 1000);
    f.lines('one.jsonl', [user('start'), ...Array.from({ length: MAX_INPUTS + 2 }, (_, i) => agent('x'.repeat(INPUT_MAX_BYTES - 1000), i + 1))]);
    const out = f.run();
    expect(out.inputs.length).toBe(MAX_INPUTS); expect(out.pending).toBe(true);
    const exported = JSON.parse(fs.readFileSync(path.join(out.run_dir, 'export.json'), 'utf8'));
    expect(exported.over_budget).toBe(false); expect(exported.window_end).toBe(at(MAX_INPUTS));
  });
  test('a budget that covers the backlog catches up in one run', () => {
    const f = fixture(); budget(f, 20);
    fs.writeFileSync(path.join(f.dir, 'state/dream.json'), JSON.stringify({ window_start: new Date(now - 72 * 3_600_000).toISOString(), running: null }));
    f.lines('one.jsonl', [user('three days ago', -60 * 3_600_000), user('today', 1)]);
    const out = f.run(); const text = f.text(out);
    expect(text).toContain('three days ago'); expect(text).toContain('today'); expect(out.pending).toBe(false);
  });
  test('a symlinked memory file stays out of the run snapshot', () => {
    const f = fixture(); fs.writeFileSync(path.join(f.root, 'shared.md'), 'shared');
    fs.writeFileSync(path.join(f.memory, 'fact.md'), 'fact');
    fs.symlinkSync(path.join(f.root, 'shared.md'), path.join(f.memory, 'link.md'));
    f.lines('one.jsonl', [user('hello')]);
    const out = f.run(); expect(out.status).toBe('ready');
    const manifest = JSON.parse(fs.readFileSync(path.join(out.run_dir, 'manifest.json'), 'utf8'));
    expect(Object.keys(manifest.files)).toEqual(['memory/fact.md']);
    expect(fs.existsSync(path.join(out.run_dir, 'before/memory/link.md'))).toBe(false);
  });
});

import { finishDream } from '../scripts/dream';
function prepare() {
  const f = fixture();
  fs.writeFileSync(path.join(f.memory, 'MEMORY.md'), '- [Fact](fact.md): one\n- [Role](feedback_role_test.md): [role discord:1] trusted\n');
  fs.writeFileSync(path.join(f.memory, 'fact.md'), 'First fact\nSecond fact\nThird fact\nFourth fact\n');
  fs.writeFileSync(path.join(f.memory, 'feedback_role_test.md'), 'Role fact\n');
  fs.writeFileSync(path.join(f.dir, 'compiled/topic-a.md'), '---\naudience: discord:1\ntags: [foundational]\n---\nPinned fact\n');
  f.lines('one.jsonl', [user('evidence'), agent('reply')]);
  const out = f.run();
  const stops = (analyzers = out.inputs.length) => {
    const rows = [...Array.from({ length: analyzers }, (_, i) => ({ agent_id: `a${i}`, agent_type: 'hermitd:dream-analyzer' })),
      { agent_id: 'o1', agent_type: 'hermitd:dream-organizer' }, { agent_id: 'o2', agent_type: 'hermitd:dream-organizer' }];
    fs.writeFileSync(path.join(out.run_dir, 'agents.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  };
  const finish = () => finishDream(f.dir, { inputs_expected: out.inputs.length, inputs_processed: out.inputs.length, failures: [], organized: true, index_entries: 2, changes: 1 });
  return { ...f, out, stops, finish };
}

describe('dream finish and undo', () => {
  for (const [name, mutate] of Object.entries({
    fact_loss: (f: ReturnType<typeof prepare>) => fs.writeFileSync(path.join(f.memory, 'fact.md'), 'Replacement A\nReplacement B\nReplacement C\nReplacement D\n'),
    role_file: (f: ReturnType<typeof prepare>) => fs.appendFileSync(path.join(f.memory, 'feedback_role_test.md'), 'changed'),
    role_index: (f: ReturnType<typeof prepare>) => fs.writeFileSync(path.join(f.memory, 'MEMORY.md'), '- [Fact](fact.md): one\n'),
    foundational: (f: ReturnType<typeof prepare>) => fs.unlinkSync(path.join(f.dir, 'compiled/topic-a.md')),
    foundational_line: (f: ReturnType<typeof prepare>) => fs.writeFileSync(path.join(f.dir, 'compiled/topic-a.md'), '---\naudience: discord:1\ntags: [foundational]\n---\nNew fact\n'),
    audience_change: (f: ReturnType<typeof prepare>) => fs.writeFileSync(path.join(f.dir, 'compiled/topic-a.md'), '---\naudience: shared\ntags: [foundational]\n---\nPinned fact\n'),
    audience_removal: (f: ReturnType<typeof prepare>) => fs.writeFileSync(path.join(f.dir, 'compiled/topic-a.md'), '---\ntags: [foundational]\n---\nPinned fact\n'),
  })) test(`${name} is flagged, keeps the changes, and undo restores byte for byte`, () => {
    const f = prepare(); const before = fs.readFileSync(path.join(f.memory, 'fact.md'));
    mutate(f); fs.writeFileSync(path.join(f.memory, 'new.md'), 'new'); f.stops();
    const digest = f.finish();
    const reason: Record<string, string> = { foundational_line: 'foundational', audience_change: 'audience', audience_removal: 'audience' };
    expect(digest.status).toBe('flagged'); expect(digest.failures).toContain(reason[name] ?? name);
    expect(fs.existsSync(path.join(f.memory, 'new.md'))).toBe(true);
    expect(f.readState().window_start).toBe(at(2));
    undoDream(f.dir);
    expect(fs.readFileSync(path.join(f.memory, 'fact.md'))).toEqual(before);
    const manifest = JSON.parse(fs.readFileSync(path.join(f.out.run_dir, 'manifest.json'), 'utf8'));
    for (const key of Object.keys(manifest.files)) {
      const target = key.startsWith('memory/') ? path.join(f.memory, key.slice(7)) : path.join(f.dir, key);
      expect(fs.readFileSync(target)).toEqual(fs.readFileSync(path.join(f.out.run_dir, 'before', key)));
    }
    expect(fs.existsSync(path.join(f.memory, 'new.md'))).toBe(false);
  });
  test('whitespace changes keep facts, all stops advance the window and finish is idempotent', () => {
    const f = prepare(); fs.writeFileSync(path.join(f.memory, 'fact.md'), ' First   fact \nSecond fact\nThird fact\nFourth fact\n');
    f.stops(); expect(f.finish().status).toBe('complete');
    expect(f.readState().window_start).toBe(at(2));
    expect(f.readState().running).toBeNull(); expect(f.finish()).toEqual({ status: 'noop' });
    expect(fs.existsSync(path.join(f.out.run_dir, 'inputs'))).toBe(false);
    expect(fs.readFileSync(path.join(f.dir, 'state/dream-log.jsonl'), 'utf8').trim().split('\n')).toHaveLength(1);
  });
  test('folding the fold-runs fixture and swapping provenance pass the fact check', () => {
    const scaffold = fs.readFileSync(path.join(import.meta.dir, '../evals/dream/fold-runs/scaffold.sh'), 'utf8');
    const page = scaffold.match(/cat > '\.hermit\/compiled\/topic-inbox-check\.md' <<'HERMIT_FIXTURE'\n([^]*?)HERMIT_FIXTURE/)![1];
    const f = fixture(), file = path.join(f.dir, 'compiled/topic-inbox-check.md');
    fs.writeFileSync(file, page);
    f.lines('one.jsonl', [user('evidence'), agent('reply')]);
    const out = f.run();
    fs.writeFileSync(file, page.slice(0, page.indexOf('## Current state')).replace(/^summary: .*$/m, 'summary: Hourly inbox-check routine: schedule, usual outcome and pitfalls.')
      + '## Current state\n- The inbox-check routine runs hourly and reads the `support/incoming` label. (session fixture-f, 2026-11-08)\n'
      + '- A fire with nothing new reports 0 actionable and sends no message. (session fixture-e, 2026-11-05)\n'
      + '- Pitfall: the mail API returned 429 because two checks overlapped; waiting 60 seconds and retrying once worked. (session fixture-e, 2026-11-05)\n');
    fs.writeFileSync(path.join(out.run_dir, 'agents.jsonl'), [{ agent_id: 'a', agent_type: 'hermitd:dream-analyzer' },
      { agent_id: 'o1', agent_type: 'hermitd:dream-organizer' }, { agent_id: 'o2', agent_type: 'hermitd:dream-organizer' }].map(r => JSON.stringify(r)).join('\n') + '\n');
    expect(finishDream(f.dir, {})).toMatchObject({ status: 'complete', failures: [] });
  });
  // Pages as small as one chat's: a few reworded lines are more than a quarter of the store.
  const reworking = (before: string, after: string) => {
    const f = fixture(), file = path.join(f.dir, 'compiled/topic-chat.md');
    fs.writeFileSync(file, before); f.lines('one.jsonl', [user('evidence'), agent('reply')]); f.run();
    fs.writeFileSync(file, after);
    return finishDream(f.dir, {}).failures;
  };
  const chat = '- Flour takes 11 days from order (session a, 2026-11-01)\n- Ana prefers answers in Portuguese (session a, 2026-11-01)\n- Next order planned for Friday (session a, 2026-11-01)\n';
  test('a small page reworded with every fact kept is not a loss', () => {
    expect(reworking(chat, '- Flour took 11 days from order, replaced: see [[topic-lead]] (session b, 2026-11-08)\n- Ana prefers to get answers in Portuguese (session b, 2026-11-08)\n- Next order is planned for Friday (session b, 2026-11-08)\n')).toEqual([]);
    expect(reworking('面粉从下单到交货需要11天\n', '面粉以前从下单到交货需要11天，已更改\n')).toEqual([]);
  });
  test('a source in another shape and the order of the lines do not matter', () => {
    const source = (id: string) => `- Caixas: 6 dias. Fonte: ${id}, 2026-11-01\n`;
    expect(reworking(source('0b1d9f5e-1111-4222-8333-444455556666'), source('7c2e8a4d-9999-4888-8777-666655554444'))).toEqual([]);
    const lines = ['Rui prefers private email\n', 'Ana likes email\n'];
    for (const after of [lines, lines.toReversed()]) expect(reworking('Ana prefers email\nRui prefers email\n', after.join(''))).toEqual([]);
  });
  test('a dropped number, a dropped line and a different fact are still losses', () => {
    expect(reworking('Flour takes 11 days from order\n', 'Flour takes 9 days from order\n')).toEqual(['fact_loss']);
    expect(reworking('Ana prefers email\nRui prefers email\nEva prefers email\n', 'Leo prefers email\n')).toEqual(['fact_loss']);
    expect(reworking('Ana prefers email updates\nRui prefers email updates\n', 'Ana prefers email updates weekly\n')).toEqual(['fact_loss']);
    expect(reworking('Project ID: 0b1d9f5e-1111-4222-8333-444455556666\n', 'Project ID: 7c2e8a4d-9999-4888-8777-666655554444\n')).toEqual(['fact_loss']);
    expect(reworking('Flour comes from Ana\nRice comes from Rui\n', 'Rice comes from Rui\n')).toEqual(['fact_loss']);
    expect(reworking(chat, '- Rice arrives on Monday\n')).toEqual(['fact_loss']);
  });
  test('missing stop keeps the window and changes despite self-reported completion', () => {
    const f = prepare(); const start = f.readState().window_start;
    fs.appendFileSync(path.join(f.memory, 'fact.md'), 'Additional fact\n'); f.stops(0);
    expect(f.finish().status).toBe('partial'); expect(f.readState().window_start).toBe(start);
    expect(fs.readFileSync(path.join(f.memory, 'fact.md'), 'utf8')).toContain('Additional fact');
  });
  test('undo restores changed and removed files, deletes created files, and protects newer edits', () => {
    const f = prepare(); fs.appendFileSync(path.join(f.memory, 'fact.md'), 'Additional fact\n');
    fs.writeFileSync(path.join(f.memory, 'new.md'), 'new');
    fs.writeFileSync(path.join(f.memory, 'conflict.md'), 'dream');
    f.stops(); expect(f.finish().status).toBe('complete');
    fs.writeFileSync(path.join(f.memory, 'conflict.md'), 'operator');
    const out = undoDream(f.dir);
    expect(out.conflicts).toEqual(['memory/conflict.md']);
    expect(fs.existsSync(path.join(f.memory, 'new.md'))).toBe(false);
    expect(fs.readFileSync(path.join(f.memory, 'fact.md'), 'utf8')).not.toContain('Additional');
  });
  test('the digest sums the last cost row per agent and keeps the evidence size', () => {
    const f = prepare();
    const rows = [{ agent_id: 'a0', agent_type: 'hermitd:dream-analyzer', total_cost_usd: 0.1 },
      { agent_id: 'a0', agent_type: 'hermitd:dream-analyzer', total_cost_usd: 0.25 },
      { agent_id: 'o1', agent_type: 'hermitd:dream-organizer', total_cost_usd: 0.5 },
      { agent_id: 'o2', agent_type: 'hermitd:dream-organizer', total_cost_usd: null }];
    fs.writeFileSync(path.join(f.out.run_dir, 'agents.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    const digest = f.finish();
    expect(digest.total_cost_usd).toBe(0.75); expect(digest.analyzer_cost_usd).toBe(0.25); expect(digest.est_tokens).toBe(f.out.est_tokens);
    const logged = JSON.parse(fs.readFileSync(path.join(f.dir, 'state/dream-log.jsonl'), 'utf8').trim());
    expect(logged.total_cost_usd).toBe(0.75); expect(logged.est_tokens).toBe(f.out.est_tokens);
  });
  test('evidence waiting over a week marks one behind notice and clears once caught up', () => {
    const f = fixture();
    fs.writeFileSync(path.join(f.dir, 'config.json'), JSON.stringify({ knowledge: { dream_max_budget_usd: budgetFor(40) } }));
    fs.writeFileSync(path.join(f.dir, 'state/dream.json'), JSON.stringify({ window_start: new Date(now - 9 * 24 * 3_600_000).toISOString(), running: null }));
    f.lines('one.jsonl', [user('old', -8 * 24 * 3_600_000), user('newer', -8 * 24 * 3_600_000 + 1), user('today', 1)]);
    const night = (at: number) => {
      const out = f.execute(() => exportDream(f.dir, at));
      const rows = [...out.inputs.map((_: string, i: number) => ({ agent_id: `a${at}-${i}`, agent_type: 'hermitd:dream-analyzer' })),
        { agent_id: `o1-${at}`, agent_type: 'hermitd:dream-organizer' }, { agent_id: `o2-${at}`, agent_type: 'hermitd:dream-organizer' }];
      fs.writeFileSync(path.join(out.run_dir, 'agents.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
      return f.execute(() => finishDream(f.dir, {}));
    };
    expect(night(now).complete).toBe(true);
    const marked = f.readState().behind_notified_at; expect(marked).toBeDefined();
    night(now + 1000); expect(f.readState().behind_notified_at).toBe(marked);
    fs.writeFileSync(path.join(f.dir, 'config.json'), JSON.stringify({ knowledge: { dream_max_budget_usd: 20 } }));
    night(now + 2000); expect(f.readState().behind_notified_at).toBeUndefined();
  });
  test('the behind notice is maintainer detail in the operator language', async () => {
    const f = fixture();
    fs.writeFileSync(path.join(f.dir, 'config.json'), JSON.stringify({ language: 'pt', operator_profile: 'non-technical', knowledge: { dream_max_budget_usd: budgetFor(40) } }));
    writePtMessages(f.dir);
    fs.writeFileSync(path.join(f.dir, 'state/dream.json'), JSON.stringify({ window_start: new Date(now - 9 * 24 * 3_600_000).toISOString(), running: null }));
    f.lines('one.jsonl', [user('old', -8 * 24 * 3_600_000), user('newer', -8 * 24 * 3_600_000 + 1), user('today', 1)]);
    const out = f.execute(() => exportDream(f.dir, now));
    const rows = [...out.inputs.map((_: string, i: number) => ({ agent_id: `a-${i}`, agent_type: 'hermitd:dream-analyzer' })),
      { agent_id: 'o1', agent_type: 'hermitd:dream-organizer' }, { agent_id: 'o2', agent_type: 'hermitd:dream-organizer' }];
    fs.writeFileSync(path.join(out.run_dir, 'agents.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    f.execute(() => finishDream(f.dir, {}));
    // A non-technical install with no maintainer chat keeps maintainer detail in Findings.
    const findings = path.join(f.dir, 'state/watchdog-events.jsonl');
    for (let i = 0; i < 100 && !fs.existsSync(findings); i++) await Bun.sleep(20);
    const notes = fs.readFileSync(findings, 'utf8');
    expect(notes).toContain(JSON.stringify(PT.t('dream_behind')).slice(1, -1));
  });
  for (const label of ['shared', 'operator']) test(`an unlabelled page gaining audience ${label} is flagged`, () => {
    const f = fixture(), page = path.join(f.dir, 'compiled/topic-legacy.md');
    fs.writeFileSync(page, 'Legacy fact\n');
    f.lines('one.jsonl', [user('evidence'), agent('reply')]);
    f.run();
    fs.writeFileSync(page, `---\naudience: ${label}\n---\nLegacy fact\n`);
    expect(finishDream(f.dir, {}).failures).toContain('audience');
  });
  test('only seven run directories remain', () => {
    const f = prepare();
    for (let i = 0; i < 8; i++) fs.mkdirSync(path.join(f.dir, 'state/dream', `2026-01-0${i + 1}T00:00:00.000Z`));
    f.stops(); f.finish();
    expect(fs.readdirSync(path.join(f.dir, 'state/dream'))).toHaveLength(7);
  });
  test('a retired topic stub and an edited page that stays unlabelled both validate', () => {
    const f = fixture();
    fs.writeFileSync(path.join(f.dir, 'compiled/topic-old.md'), '---\naudience: discord:1\n---\nMerged fact\n');
    fs.writeFileSync(path.join(f.dir, 'compiled/topic-new.md'), '---\naudience: discord:1\n---\nOther fact\n');
    fs.writeFileSync(path.join(f.dir, 'compiled/topic-legacy.md'), 'Legacy fact\n');
    f.lines('one.jsonl', [user('evidence'), agent('reply')]);
    const out = f.run();
    fs.writeFileSync(path.join(f.dir, 'compiled/topic-new.md'), '---\naudience: discord:1\n---\nOther fact\nMerged fact\n');
    fs.writeFileSync(path.join(f.dir, 'compiled/topic-old.md'), 'MOVED TO [[topic-new]]');
    fs.writeFileSync(path.join(f.dir, 'compiled/topic-legacy.md'), 'Legacy fact\nNew fact\n');
    fs.writeFileSync(path.join(out.run_dir, 'agents.jsonl'), [{ agent_id: 'a', agent_type: 'hermitd:dream-analyzer' },
      { agent_id: 'o1', agent_type: 'hermitd:dream-organizer' }, { agent_id: 'o2', agent_type: 'hermitd:dream-organizer' }].map(r => JSON.stringify(r)).join('\n') + '\n');
    expect(finishDream(f.dir, {}).status).toBe('complete');
    expect(f.run()).toEqual({ status: 'empty' });
  });
});
