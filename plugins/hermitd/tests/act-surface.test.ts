import { test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { actSurfaceLine } from '../scripts/lib/act-surface';
import { runScript } from './helpers/run';

const lab = (config: Record<string, unknown>, channel = {}) => ({
  channels: { discord: channel }, routes: { home: { to: 'discord:100' }, lab_chat: { to: 'discord:900', private: true } },
  ...config, chat_commands: { $access: 1 },
});

for (const [label, config, expected] of [
  ['technical detail in the home chat keeps the default', lab({ send: { technical: ['home'] } }), false],
  ['technical detail on the host keeps the default', lab({}), false],
  ['technical detail in a chat of its own', lab({ send: { technical: ['lab_chat'] } }), true],
  ['a chat on a channel that is off does not count', lab({ send: { technical: ['lab_chat'] } }, { enabled: false }), false],
] as const) {
  test(`act surface: ${label}`, () => {
    const line = actSurfaceLine(config);
    if (expected) expect(line).toStartWith('act_surface: provider.');
    else expect(line).toBeNull();
  });
}

test('startup context carries the act surface line only when technical detail has its own chat', async () => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'act-surface-'));
  try {
    const hermit = path.join(dir, '.hermit');
    fs.mkdirSync(hermit);
    const write = (config: object) => fs.writeFileSync(path.join(hermit, 'config.json'), JSON.stringify(config));
    const env = { HERMIT_RESIDENT: '1', CLAUDE_CONFIG_DIR: path.join(dir, 'cc'), ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_USE_BEDROCK: '', CLAUDE_CODE_USE_VERTEX: '', CLAUDE_CODE_USE_FOUNDRY: '' };
    const run = (source: string) => runScript('startup-context.ts', { cwd: dir, env, stdin: JSON.stringify({ source, session_id: 'resident' }) });

    write(lab({}));
    expect((await run('startup')).stdout).not.toContain('act_surface');

    // Four channel format hints fill most of the compaction cap; the whole rule still survives.
    const full = { ...lab({ send: { technical: ['lab_chat'] } }), channels: { discord: {}, slack: { format: 'slack' }, matrix: { format: 'matrix' }, signal: { format: 'signal' } } };
    const provider = actSurfaceLine(full)!;
    write(full);
    expect((await run('startup')).stdout).toContain(`${provider}\n`);
    const compact = (await run('compact')).stdout;
    expect(compact).not.toContain('Task policy');
    expect(compact).toContain(`${provider}\n`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
