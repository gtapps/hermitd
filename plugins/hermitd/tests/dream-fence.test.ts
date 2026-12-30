import { afterAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { runScript } from './helpers/run';
import { freshDirFactory } from './helpers/workdir';
import { memoryDirFor } from '../scripts/lib/cc-compat';
import { exportDream, finishDream, undoDream } from '../scripts/dream';
const { freshDir, cleanup } = freshDirFactory('dream-fence-');
afterAll(cleanup);
function fixture() {
  const root = freshDir(), dir = path.join(root, '.hermit'), config = path.join(root, 'cc'), memory = memoryDirFor(root, config);
  fs.mkdirSync(memory, { recursive: true }); fs.mkdirSync(path.join(root, '.git'));
  fs.mkdirSync(path.join(dir, 'compiled'), { recursive: true });
  for (const file of [path.join(config, 'settings.json'), path.join(root, '.claude/settings.json'), path.join(root, '.claude/settings.local.json'), path.join(dir, 'claude-settings.json')]) {
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, '{}');
  }
  const run = (payload: any) => runScript('dream-fence.ts', { cwd: root, env: { AGENT_DIR: dir, CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_PROJECT_DIR_NAME: '' }, stdin: typeof payload === 'string' ? payload : JSON.stringify(payload) });
  const write = (file: string, tool = 'Write') => ({ agent_type: 'hermitd:dream-analyzer', tool_name: tool, tool_input: { file_path: file, content: 'new' } });
  return { root, dir, memory, run, write };
}
test('dream workers write memory and only topic pages; other callers are silent', async () => {
  const f = fixture();
  for (const file of [path.join(f.memory, 'fact.md'), path.join(f.dir, 'compiled/topic-a.md')]) {
    for (const tool of ['Write', 'Edit']) expect((await f.run(f.write(file, tool))).stdout).toBe('');
  }
  expect((await f.run({ ...f.write('/outside'), agent_type: 'other' })).stdout).toBe('');
  for (const payload of [f.write(path.join(f.memory, 'feedback_role_x.md')), f.write(path.join(f.dir, 'compiled/assessment-a.md')), f.write(path.join(f.root, 'outside')),
    f.write(f.memory + '/../memory/fact.md'), '{', { agent_type: 'hermitd:dream-organizer' }]) {
    const result = await f.run(payload); expect(result.exitCode).toBe(0); expect(result.stdout).toContain('"permissionDecision":"deny"');
  }
});
test('a write larger than the hook input cap outside the dream is not denied', async () => {
  const f = fixture();
  const result = await f.run({ agent_type: 'other', tool_name: 'Write', tool_input: { file_path: path.join(f.root, 'big'), content: 'x'.repeat(2 * 1024 * 1024) } });
  expect(result.exitCode).toBe(0); expect(result.stdout).toBe('');
});
test('symlinks and dangling symlink parents cannot escape', async () => {
  const f = fixture();
  fs.symlinkSync(f.root, path.join(f.memory, 'escape'));
  fs.symlinkSync(path.join(f.root, 'absent'), path.join(f.memory, 'dangling'));
  fs.symlinkSync(path.join(f.root, 'outside'), path.join(f.dir, 'compiled/topic-link.md'));
  fs.writeFileSync(path.join(f.root, 'shared.md'), 'shared'); fs.symlinkSync(path.join(f.root, 'shared.md'), path.join(f.memory, 'link.md'));
  for (const file of [path.join(f.memory, 'escape/out.md'), path.join(f.memory, 'dangling/out.md'), path.join(f.dir, 'compiled/topic-link.md'), path.join(f.memory, 'link.md')]) {
    expect((await f.run(f.write(file))).stdout).toContain('deny');
  }
});

describe('lines changed since the last dream', () => {
  const HOUR = 3_600_000, DAY = 24 * HOUR, start = Date.parse('2026-11-08T03:00:00Z');
  const page = (days: string, extra = '', summary = 'Lead times.') => `---\ntitle: Lead times\ntype: topic\naudience: shared\nsummary: ${summary}\n---\n## Flour\n- Flour: ${days} from order\n${extra}`;
  function nights() {
    const f = fixture(), file = path.join(f.dir, 'compiled/topic-lead.md'), transcripts = path.dirname(f.memory);
    const env = { AGENT_DIR: f.dir, CLAUDE_CONFIG_DIR: path.join(f.root, 'cc'), CLAUDE_CODE_PROJECT_DIR_NAME: '' };
    fs.mkdirSync(path.join(f.dir, 'state'), { recursive: true });
    fs.writeFileSync(path.join(f.dir, 'config.json'), '{}');
    const inEnv = (fn: () => any) => {
      const before = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
      Object.assign(process.env, env);
      try { return fn(); } finally { for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    };
    // What someone writes on the page at `at`, and the conversation that goes on after it.
    const day = (at: number, text: string) => { fs.writeFileSync(file, text); fs.utimesSync(file, at / 1000, at / 1000); talk(at + 1000); };
    const talk = (at: number) => fs.appendFileSync(path.join(transcripts, 'one.jsonl'), JSON.stringify({ type: 'user', timestamp: new Date(at).toISOString(), message: { content: 'talk' } }) + '\n');
    const begin = (at: number) => { const out = inEnv(() => exportDream(f.dir, at)); expect(out.status).toBe('ready'); return out; };
    const end = (out: any, complete = true) => {
      const types = complete ? ['dream-analyzer', 'dream-organizer', 'dream-organizer'] : ['dream-analyzer'];
      fs.writeFileSync(path.join(out.run_dir, 'agents.jsonl'), types.map((type, i) => JSON.stringify({ agent_id: `a${i}`, agent_type: `hermitd:${type}` })).join('\n') + '\n');
      return inEnv(() => finishDream(f.dir, {}));
    };
    const reason = async (tool: string, input: object, target = file) => {
      const out = (await f.run({ agent_type: 'hermitd:dream-analyzer', tool_name: tool, tool_input: { file_path: target, ...input } })).stdout;
      return out && JSON.parse(out).hookSpecificOutput.permissionDecisionReason;
    };
    // A worker's own addition: past the fence, then on the page.
    const add = async (line: string) => { const content = fs.readFileSync(file, 'utf8') + line; expect(await reason('Write', { content })).toBe(''); fs.writeFileSync(file, content); };
    const revert = () => reason('Edit', { old_string: '9 days', new_string: '11 days' });
    return { ...f, file, day, talk, begin, end, reason, add, revert, undo: () => inEnv(() => undoDream(f.dir)) };
  }
  /** One quiet night with the old value, then the day someone corrects it. */
  function corrected(extra = '') {
    const n = nights();
    n.day(start - 2 * DAY, page('11 days')); n.talk(start - HOUR); n.end(n.begin(start));
    n.day(start + 12 * HOUR, page('9 days', extra));
    return n;
  }
  test('an Edit or a whole-page Write that undoes a correction is refused and names the line', async () => {
    const n = corrected(); n.begin(start + DAY);
    expect(await n.revert()).toContain('- Flour: 9 days from order');
    expect(await n.reason('Write', { content: page('11 days') })).toContain('- Flour: 9 days from order');
    expect(await n.reason('Write', { content: 'MOVED TO [[topic-other]]' })).toContain('- Flour: 9 days from order');
    expect(await n.reason('Edit', { old_string: 'days', new_string: 'weeks', replace_all: true })).toContain('- Flour: 9 days from order');
    expect(await n.reason('Edit', { old_string: '9  days', new_string: '11 days' })).toContain('Read the page again');
  });
  const started = (n: ReturnType<typeof nights>, agent = 'dream-analyzer') => n.run({ hook_event_name: 'SubagentStart', agent_type: `hermitd:${agent}` }).then(result => result.stdout);
  test('both workers start with the changed shared lines, and only those', async () => {
    const n = corrected();
    fs.writeFileSync(path.join(n.dir, 'compiled/topic-private.md'), '---\naudience: discord:9\n---\nPrivate: 5 days\n');
    expect(await started(n)).toBe('');
    n.begin(start + DAY);
    for (const agent of ['dream-analyzer', 'dream-organizer']) {
      const { hookEventName, additionalContext } = JSON.parse(await started(n, agent)).hookSpecificOutput;
      expect(hookEventName).toBe('SubagentStart');
      expect(additionalContext.slice(0, 2000)).toContain('read the file it was saved to in full');
      expect(additionalContext).toContain('topic-lead.md\n');
      expect(additionalContext).toContain('## Flour\n- Flour: 9 days from order');
      expect(additionalContext).not.toContain('Private');
      expect(additionalContext).not.toContain('Lead times.');
    }
    const hooks = JSON.parse(fs.readFileSync(path.join(import.meta.dir, '../hooks/hooks.json'), 'utf8')).hooks.SubagentStart;
    expect(hooks.some((hook: any) => new RegExp(hook.matcher).test('hermitd:dream-organizer') && hook.hooks[0].args.at(-1).endsWith('/dream-fence.ts'))).toBe(true);
  });
  test('a night with no changed line adds nothing to the workers', async () => {
    const n = corrected(); n.end(n.begin(start + DAY)); n.talk(start + 36 * HOUR); n.begin(start + 2 * DAY);
    expect(await started(n)).toBe('');
  });
  test('the refusal and both prompts make the changed line the later correction', async () => {
    const n = corrected(); n.begin(start + DAY);
    expect(await n.revert()).toContain('put no older value or CONFLICT line beside them');
    for (const agent of ['analyzer', 'organizer']) {
      const text = fs.readFileSync(path.join(import.meta.dir, `../agents/dream-${agent}.md`), 'utf8');
      expect(text).toContain('changed on a shared page since the last dream is the plainly later correction');
      expect(text).toContain('Whatever the other rules say about one chat\'s facts or noting replaced values');
      expect(text).toContain('do not move or copy it to a chat\'s page');
    }
  });
  test('other changes to that page go through', async () => {
    const n = corrected(); n.begin(start + DAY);
    for (const content of [page('9 days', '- Boxes: 6 days\n'), page('9 days').replace('- Flour', '  -   Flour')]) {
      expect(await n.reason('Write', { content })).toBe('');
    }
    expect(await n.reason('Edit', { old_string: 'Lead times.', new_string: 'Delivery times.' })).toBe('');
    expect(await n.reason('Write', { content: page('11 days') }, path.join(n.dir, 'compiled/topic-new.md'))).toBe('');
  });
  test('a source added to a held line would free it, so it is refused too', async () => {
    const n = corrected(); n.begin(start + DAY);
    expect(await n.reason('Edit', { old_string: 'from order', new_string: 'from order (session b, 2026-11-08)' })).toContain('- Flour: 9 days from order');
  });
  test('a value corrected to one already under another heading is held', async () => {
    const n = nights(), rows = (flour: string) => `## Flour\n- ${flour}\n## Rice\n- 9 days\n`;
    n.day(start - 2 * DAY, rows('11 days')); n.talk(start - HOUR); n.end(n.begin(start));
    n.day(start + 12 * HOUR, rows('9 days')); n.begin(start + DAY);
    expect(await n.reason('Write', { content: rows('11 days') })).toContain('## Flour\n- 9 days');
    expect(await n.reason('Write', { content: `## Eggs\n- 9 days\n${rows('11 days')}` })).toContain('## Flour\n- 9 days');
  });
  test('a correction someone makes while the dream runs is held the next night, and the dream\'s own line is not', async () => {
    const n = nights(); n.day(start - 2 * DAY, page('11 days')); n.talk(start - HOUR);
    const run = n.begin(start); await n.add('- Written by the dream\n');
    fs.writeFileSync(n.file, fs.readFileSync(n.file, 'utf8').replace('11 days', '9 days')); n.end(run);
    n.talk(start + 12 * HOUR); n.begin(start + DAY);
    expect(await n.revert()).toContain('- Flour: 9 days from order');
    expect(await n.reason('Edit', { old_string: '- Written by the dream\n', new_string: '' })).toBe('');
  });
  test('an unreadable state refuses the write', async () => {
    const n = corrected(); n.begin(start + DAY); fs.writeFileSync(path.join(n.dir, 'state/dream.json'), '{');
    expect(await n.revert()).toContain('Cannot resolve dream write target');
    expect(await started(n)).toBe('');
  });
  test('a longer number is not the same line', async () => {
    const n = nights(); n.day(start - HOUR, 'Lead time: 1\n'); n.begin(start);
    expect(await n.reason('Write', { content: 'Lead time: 11\n' })).toContain('Lead time: 1');
  });
  test('a summary changed that day stays, and older lines beside it do not', async () => {
    const n = corrected(); n.day(start + 13 * HOUR, page('9 days', '', 'Flour takes 9 days.')); n.begin(start + DAY);
    expect(await n.reason('Edit', { old_string: 'takes 9 days', new_string: 'takes 11 days' })).toContain('summary: Flour takes 9 days.');
  });
  test('only the last value of the day is held', async () => {
    const n = corrected(); n.day(start + 13 * HOUR, page('8 days')); n.begin(start + DAY);
    expect(await n.reason('Edit', { old_string: '8 days', new_string: '9 days' })).toContain('- Flour: 8 days from order');
  });
  test('lines are free again once the window passed them, and the dream may change its own', async () => {
    const n = corrected(); const run = n.begin(start + DAY);
    await n.add('- Written by the dream\n');
    expect(n.end(run).status).toBe('complete');
    n.talk(start + 36 * HOUR); n.begin(start + 2 * DAY);
    expect(await n.reason('Write', { content: page('10 days') })).toBe('');
  });
  test('a run that did not finish keeps the lines held but not the ones it wrote', async () => {
    const n = corrected(); const run = n.begin(start + DAY);
    await n.add('- Written by the dream\n');
    expect(n.end(run, false).status).toBe('partial');
    n.begin(start + 2 * DAY);
    expect(await n.revert()).toContain('- Flour: 9 days from order');
    expect(await n.reason('Edit', { old_string: '- Written by the dream\n', new_string: '' })).toBe('');
  });
  test('an edit made after a run crashed is held, though that run wrote the same line and closes later', async () => {
    const n = nights(); n.day(start - 2 * DAY, page('11 days')); n.talk(start - HOUR); n.begin(start);
    expect(await n.reason('Edit', { old_string: '11 days', new_string: '9 days' })).toBe('');
    n.day(start + 12 * HOUR, page('9 days')); n.begin(start + DAY);
    expect(await n.revert()).toContain('- Flour: 9 days from order');
  });
  test('the first night after the update holds pages edited since the window opened', async () => {
    const n = nights();
    fs.writeFileSync(path.join(n.dir, 'state/dream.json'), JSON.stringify({ window_start: new Date(start - DAY).toISOString(), running: null }));
    n.day(start - HOUR, page('9 days')); n.begin(start);
    expect(await n.revert()).toContain('- Flour: 9 days from order');
  });
  test('what an undo brought back is held', async () => {
    const n = corrected(); const run = n.begin(start + DAY);
    fs.writeFileSync(n.file, page('11 days')); n.end(run);
    expect(n.undo().restored).toEqual(['compiled/topic-lead.md']);
    n.talk(start + 36 * HOUR); n.begin(start + 2 * DAY);
    expect(await n.revert()).toContain('- Flour: 9 days from order');
  });
});
