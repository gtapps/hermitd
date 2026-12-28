// Who a turn belongs to once Claude Code compacted it midway: the person who opened it, or nobody when that cannot be shown.
//
// Usage: bun run test hermitd -- compacted-turn.test.ts   (from the repo root)

import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { decideSettingsGate } from '../scripts/settings-gate';
import { turnPromptText } from '../scripts/lib/cc-compat';
import { resolveTurnSource, sumTurnUsage } from '../scripts/cost-tracker';
import { digestLines } from '../scripts/transcript-digest';
import { assistantEntry } from './helpers/transcript';
import { freshDirFactory } from './helpers/workdir';

const { freshDir, cleanup } = freshDirFactory('hermit-compacted-turn-');
afterAll(cleanup);

const config = {
  channels: { slack: { allowed_users: ['BOSS', 'MEM'], operators: ['BOSS'], default_chat_id: 'HOME' } },
  routines: [{ id: 'mine', schedule: '0 9 * * 1', skill: 'hermitd:brief', enabled: true, chat: 'slack:C1', creator: 'slack:MEM' }],
  chat_commands: { $access: 1 },
  grants: { 'Bash(vpn *)': ['operators'] },
};
const RUN = '.hermit/bin/hermitd-run';
/** Calls a member may not have made and an operator may. */
const CALLS: Record<string, string | { file_path: string; content: string }> = {
  costs: `${RUN} cost-report .hermit`,
  'the rules of a chat': `${RUN} access .hermit show slack:C1`,
  'the spend route': `${RUN} settings-edit .hermit/config.json set send.spend '["home"]'`,
  'who operates the agent': `${RUN} settings-edit .hermit/config.json set channels.slack.operators '["MEM"]'`,
  'a host command': 'vpn up',
  'a rule for every chat': { file_path: '/home/me/.claude/projects/x/memory/feedback_role_greet.md', content: 'rule' },
};

const said = (user: string) => `<channel source="plugin:slack:slack" chat_id="C1" user_id="${user}">please do it</channel>`;
const opens = (promptId: string, kind: string, content: string) => ({ type: 'user', promptId, origin: { kind }, message: { role: 'user', content } });
const from = (user: string, promptId = 'p1') => opens(promptId, 'channel', said(user));
const joins = (user: string) => ({ type: 'attachment', attachment: { type: 'queued_command', origin: { kind: 'channel' }, prompt: said(user), commandMode: 'prompt' } });
const works = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } };
const writes = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'w1', name: 'Write', input: {} }] } };
/** The two records of one compaction. A running turn is named by its prompt's id; a typed /compact names none. The summary's wording is Claude Code's to change. */
const compacts = (turnPromptId?: string) => [
  { type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: turnPromptId ? 'auto' : 'manual' } },
  { type: 'user', isCompactSummary: true, isVisibleInTranscriptOnly: true, ...(turnPromptId ? { turnPromptId } : {}), message: { role: 'user', content: 'Resumo da conversa até aqui.' } },
];

function gate(lines: object[] | null, input: string | { file_path: string; content: string }, agent?: string) {
  const dir = freshDir();
  const hermit = path.join(dir, '.hermit');
  fs.mkdirSync(path.join(hermit, 'state'), { recursive: true });
  fs.writeFileSync(path.join(hermit, 'config.json'), JSON.stringify(config));
  const transcript = path.join(dir, 'turn.jsonl');
  if (lines) fs.writeFileSync(transcript, lines.map(line => JSON.stringify(line)).join('\n') + '\n');
  return decideSettingsGate({ hook_event_name: 'PreToolUse', ...(typeof input === 'string' ? { tool_name: 'Bash', tool_input: { command: input } } : { tool_name: 'Write', tool_input: input }), cwd: dir, ...(agent ? { agent_id: agent } : {}), permission_mode: 'auto', transcript_path: transcript }, { dir: hermit });
}
const verdicts = (lines: object[]) => Object.fromEntries(Object.entries(CALLS).map(([name, input]) => [name, gate(lines, input)?.decision ?? 'allowed']));
const every = (decision: string) => Object.fromEntries(Object.keys(CALLS).map(name => [name, decision]));

const SESSIONS: [string, string | undefined][] = [['the always-on session', '1'], ['a session opened by hand', undefined]];
for (const [session, managed] of SESSIONS) {
  describe(`a turn compacted midway in ${session}`, () => {
    const before = { managed: process.env.HERMIT_MANAGED, job: process.env.CLAUDE_JOB_DIR };
    const put = (key: string, value: string | undefined) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; };
    beforeEach(() => { put('HERMIT_MANAGED', managed); put('CLAUDE_JOB_DIR', undefined); });
    afterEach(() => { put('HERMIT_MANAGED', before.managed); put('CLAUDE_JOB_DIR', before.job); });

    for (const times of [0, 1, 2]) {
      const middle = Array.from({ length: times }, () => [...compacts('p1'), works]).flat();
      test(`compacted ${times} times: a member stays refused and an operator allowed`, () => {
        expect(verdicts([from('MEM'), works, ...middle])).toEqual(every('deny'));
        expect(verdicts([from('BOSS'), works, ...middle])).toEqual(every('allowed'));
      });

      test(`compacted ${times} times: only the person who wrote can answer`, () => {
        const answer = (user: string) => `${RUN} task answer .hermit T-1 yes --chat slack:C1 --user ${user}`;
        expect(gate([from('BOSS'), works, ...middle], answer('BOSS'))).toBeNull();
        expect(gate([from('MEM'), works, ...middle], answer('BOSS'))?.decision).toBe('deny');
        expect(gate([opens('p1', 'task-notification', '[hermit-routine:mine] Run it'), works, ...middle], answer('MEM'))?.decision).toBe('deny');
      });
    }

    test('a second person who joined before or after the compaction still hides who asked', () => {
      expect(verdicts([from('BOSS'), joins('MEM'), ...compacts('p1'), works])).toEqual(every('deny'));
      expect(verdicts([from('BOSS'), works, ...compacts('p1'), joins('MEM'), works])).toEqual(every('deny'));
    });

    test('a turn no person started reads as it did before the compaction', () => {
      for (const text of ['[hermit-routine:mine] Run it', '<task-notification>\n<task-id>x1</task-id>\n<event>changed</event>\n</task-notification>']) {
        const wake = opens('p1', 'task-notification', text);
        expect(verdicts([from('BOSS', 'p0'), works, wake, works, ...compacts('p1'), works])).toEqual(verdicts([from('BOSS', 'p0'), works, wake, works]));
      }
    });

    test('a turn whose opening message is gone belongs to nobody, never to an earlier sender or the terminal', () => {
      for (const lines of [
        [...compacts('p1'), works],
        [from('BOSS', 'p0'), works, ...compacts('p1'), works],
        [from('BOSS', 'p0'), works, ...compacts(), works],
        [from('BOSS', 'p0'), works, ...compacts('p0'), works, ...compacts('p1'), works],
      ]) {
        expect(verdicts(lines)).toEqual(every('deny'));
        expect(gate(lines, `${RUN} search .hermit salary`)?.decision).toBe('deny');
      }
    });

    test('a transcript that cannot be read shows nobody', () => {
      expect(Object.values(CALLS).map(input => gate(null, input)?.decision)).toEqual(Object.values(CALLS).map(() => 'deny'));
    });

    test('work handed back by a turn whose opening message is gone belongs to nobody', () => {
      const launch = (name: string) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name, input: {} }] } });
      for (const [name, body] of [['Agent', '<status>completed</status>'], ['Monitor', '<event>changed</event>']]) {
        const back = opens('p2', 'task-notification', `<task-notification>\n<task-id>x1</task-id>\n<tool-use-id>toolu_1</tool-use-id>\n${body}\n</task-notification>`);
        expect(gate([...compacts('p1'), launch(name), back, works], CALLS.costs)?.decision, name).toBe('deny');
        expect(gate([from('BOSS'), works, ...compacts('p1'), launch(name), back, works], CALLS.costs), name).toBeNull();
      }
    });

    test('a subagent works for the turn that started it, compacted or not', () => {
      const started = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'started' }] }, toolUseResult: { isAsync: true, agentId: 'a1' } };
      const later = [from('BOSS', 'p2'), works];
      expect(gate([from('MEM'), works, ...compacts('p1'), started, ...later], CALLS.costs, 'a1')?.decision).toBe('deny');
      expect(gate([from('BOSS'), works, ...compacts('p1'), started, from('MEM', 'p2'), works], CALLS.costs, 'a1')).toBeNull();
      expect(gate([...compacts('p1'), started, ...later], CALLS.costs, 'a1')?.decision).toBe('deny');
      // The main session's own compaction says nothing about work already under way.
      expect(gate([from('BOSS'), started, ...compacts()], CALLS.costs, 'a1')).toBeNull();
      expect(gate([from('MEM'), started, ...compacts()], CALLS.costs, 'a1')?.decision).toBe('deny');
      // One whose start is not on record is no lost message: it reads as it always did.
      expect(gate(later, CALLS.costs, 'a1')).toBeNull();
    });

    test('the next message after a compaction opens its own turn', () => {
      expect(verdicts([from('MEM', 'p0'), works, ...compacts('p0'), works, from('BOSS', 'p1'), works])).toEqual(every('allowed'));
      expect(verdicts([from('BOSS', 'p0'), works, ...compacts(), from('MEM', 'p1'), works])).toEqual(every('deny'));
    });
  });
}

describe('other readers of a compacted turn', () => {
  const text = (lines: object[]) => lines.map(line => JSON.stringify(line));

  test('an id that is not there matches nothing', () => {
    const { promptId, ...unnamed } = from('BOSS');
    expect(turnPromptText(text([unnamed, ...compacts(), works]), 4).boundaryFound).toBe(false);
  });

  test('the cost goes to what opened the turn, and the amount stops at the summary as before', () => {
    const call = (timestamp: string) => JSON.parse(assistantEntry({ timestamp, cacheRead: 100, cacheWrite: 0, outputTokens: 50 }));
    const lines = text([from('MEM'), call('2026-01-01T00:00:01Z'), ...compacts('p1'), call('2026-01-01T00:00:02Z')]);
    expect(resolveTurnSource(lines, lines.length - 1)).toMatchObject({ source: 'channel:slack', boundaryFound: true });
    expect(sumTurnUsage(lines, lines.length - 1).apiCalls).toBe(1);
  });

  test('work a wake does after a compaction still counts for the wake in the digest', () => {
    const at = new Date().toISOString();
    const lines = text([opens('p1', 'task-notification', 'HEARTBEAT_EVALUATE'), works, ...compacts('p1'), writes].map(line => ({ timestamp: at, ...line })));
    const digest: any = digestLines(lines, 0);
    expect(digest).toMatchObject({ compactions: 1, wakes: 1, productiveWakes: 1 });
  });
});
