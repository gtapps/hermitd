import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { runScript } from './helpers/run';
import { freshDirFactory } from './helpers/workdir';

const { freshDir, cleanup } = freshDirFactory('hermit-turn-origin-');
afterAll(cleanup);

function fixture(config: Record<string, unknown> = {}): string {
  const dir = freshDir();
  const hermit = path.join(dir, '.hermit');
  fs.mkdirSync(path.join(hermit, 'state'), { recursive: true });
  fs.writeFileSync(path.join(hermit, 'config.json'), JSON.stringify(config));
  return dir;
}

async function runOrigin(dir: string, stdin: string) {
  const res = await runScript('turn-origin.ts', {
    stdin,
    cwd: dir,
    env: { AGENT_DIR: path.join(dir, '.hermit') },
  });
  expect(res.exitCode).toBe(0);
  return JSON.parse(res.stdout);
}

describe('turn-origin CLI', () => {
  test('proven terminal turn reports operator: true', async () => {
    const dir = fixture();
    const transcript = path.join(dir, 't.jsonl');
    fs.writeFileSync(transcript, JSON.stringify({
      type: 'user',
      origin: { kind: 'human' },
      message: { content: 'publish the issue' },
    }) + '\n');

    const out = await runOrigin(dir, JSON.stringify({ transcript_path: transcript, cwd: dir }));
    expect(out).toEqual({ kind: 'terminal', primary: false, proven: true, wake: false, operator: true });
  });

  test('proven primary-operator channel turn reports operator: true', async () => {
    const dir = fixture({
      channels: { discord: { allowed_users: ['42', '99'], operators: ['42'] } },
    });
    const transcript = path.join(dir, 't.jsonl');
    fs.writeFileSync(transcript, JSON.stringify({
      type: 'user',
      origin: { kind: 'channel' },
      message: {
        content: '<channel source="plugin:discord:discord" chat_id="1001" user_id="42" user="op">yes file it</channel>',
      },
    }) + '\n');

    const out = await runOrigin(dir, JSON.stringify({ transcript_path: transcript, cwd: dir }));
    expect(out).toEqual({ kind: 'channel', primary: true, proven: true, wake: false, operator: true });
  });

  test('non-primary channel member reports operator: false', async () => {
    const dir = fixture({
      channels: { discord: { allowed_users: ['42', '99'], operators: ['42'] } },
    });
    const transcript = path.join(dir, 't.jsonl');
    fs.writeFileSync(transcript, JSON.stringify({
      type: 'user',
      origin: { kind: 'channel' },
      message: {
        content: '<channel source="plugin:discord:discord" chat_id="1001" user_id="99" user="member">file it</channel>',
      },
    }) + '\n');

    const out = await runOrigin(dir, JSON.stringify({ transcript_path: transcript, cwd: dir }));
    expect(out).toEqual({ kind: 'channel', primary: false, proven: true, wake: false, operator: false });
  });

  test('bound routine wake reports wake: true and operator: false', async () => {
    const dir = fixture({
      channels: { discord: { allowed_users: ['42'], operators: ['42'] } },
      routines: [{ id: 'daily-check', chat: 'discord:1001', schedule: '0 9 * * *', skill: 'test', enabled: true }],
    });
    const transcript = path.join(dir, 't.jsonl');
    fs.writeFileSync(transcript, JSON.stringify({
      type: 'user',
      origin: { kind: 'task-notification' },
      message: {
        content: '<task-notification>\n<task-id>m1</task-id>\n<summary>Monitor event: "routine-monitor"</summary>\n<event>ROUTINE_DUE [hermit-routine:daily-check]</event>\n</task-notification>',
      },
    }) + '\n');

    const out = await runOrigin(dir, JSON.stringify({ transcript_path: transcript, cwd: dir }));
    expect(out).toEqual({ kind: 'channel', primary: false, proven: true, wake: true, operator: false });
  });

  test('subagent completion handback from primary channel reports wake: true and operator: false', async () => {
    const dir = fixture({
      channels: { discord: { allowed_users: ['42'], operators: ['42'] } },
    });
    const transcript = path.join(dir, 't.jsonl');
    const lines = [
      JSON.stringify({
        type: 'user',
        origin: { kind: 'channel' },
        message: {
          content: '<channel source="plugin:discord:discord" chat_id="1001" user_id="42" user="op">start worker</channel>',
        },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', id: 'toolu_agent_1', name: 'Agent', input: { prompt: 'do work' } }],
        },
      }),
      JSON.stringify({
        type: 'user',
        toolUseResult: { agentId: 'a123456' },
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'toolu_agent_1', content: 'agentId: a123456' }],
        },
      }),
      JSON.stringify({
        type: 'user',
        message: {
          content: '<task-notification>\n<task-id>a123456</task-id>\n<status>completed</status>\n<result>done</result>\n</task-notification>',
        },
      }),
    ];
    fs.writeFileSync(transcript, lines.join('\n') + '\n');

    const out = await runOrigin(dir, JSON.stringify({ transcript_path: transcript, cwd: dir }));
    expect(out.kind).toBe('channel');
    expect(out.wake).toBe(true);
    expect(out.operator).toBe(false);
  });

  test('joined second-sender turn reports proven: false and operator: false', async () => {
    const dir = fixture({
      channels: { discord: { allowed_users: ['42', '99'], operators: ['42'] } },
    });
    const transcript = path.join(dir, 't.jsonl');
    const lines = [
      JSON.stringify({
        type: 'user',
        origin: { kind: 'channel' },
        message: {
          content: '<channel source="plugin:discord:discord" chat_id="1001" user_id="42" user="op">yes file it</channel>',
        },
      }),
      JSON.stringify({
        type: 'attachment',
        attachment: {
          type: 'queued_command',
          origin: { kind: 'channel' },
          prompt: '<channel source="plugin:discord:discord" chat_id="1001" user_id="99" user="member">wait</channel>',
        },
      }),
    ];
    fs.writeFileSync(transcript, lines.join('\n') + '\n');

    const out = await runOrigin(dir, JSON.stringify({ transcript_path: transcript, cwd: dir }));
    expect(out).toEqual({ kind: 'channel', primary: true, proven: false, wake: false, operator: false });
  });

  test('empty or invalid stdin reports unknown and operator: false', async () => {
    const dir = fixture();
    expect(await runOrigin(dir, '')).toEqual({ kind: 'unknown', primary: false, proven: false, wake: false, operator: false });
    expect(await runOrigin(dir, '{bad')).toEqual({ kind: 'unknown', primary: false, proven: false, wake: false, operator: false });
    expect(await runOrigin(dir, JSON.stringify({ cwd: dir }))).toEqual({ kind: 'unknown', primary: false, proven: false, wake: false, operator: false });
  });
});
