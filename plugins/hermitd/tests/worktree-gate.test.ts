// Contract tests for scripts/worktree-gate.ts, the PreToolUse gate on EnterWorktree
// in the resident's launch overlay. Exercised as a subprocess (stdin in, exit code
// and stderr out), the boundary Claude Code sees.
//
// Usage: bun run test hermitd -- tests/worktree-gate.test.ts   (from the repo root)

import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { runScript } from './helpers/run';
import { setupWorkdir } from './helpers/workdir';

const PAYLOAD = { tool_name: 'EnterWorktree', tool_input: { name: 'feature' } };

async function gate(opts: { config?: object; env?: Record<string, string>; stdin?: string } = {}) {
  const wd = setupWorkdir();
  try {
    if (opts.config) fs.writeFileSync(path.join(wd.dir, '.hermit', 'config.json'), JSON.stringify(opts.config));
    return await runScript('worktree-gate.ts', {
      stdin: opts.stdin ?? JSON.stringify(PAYLOAD),
      cwd: wd.dir,
      env: { HERMIT_MANAGED: '1', ...opts.env },
    });
  } finally { wd.cleanup(); }
}

describe('worktree-gate', () => {
  test('denies EnterWorktree on the managed session with a redirect', async () => {
    const r = await gate();
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toContain('Do not retry EnterWorktree');
    expect(r.stderr).toContain('spawn-session --worktree');
  });

  test('denies a subagent call too: its EnterWorktree acts on the parent session', async () => {
    const r = await gate({ stdin: JSON.stringify({ ...PAYLOAD, agent_id: 'a1', agent_type: 'general-purpose' }) });
    expect(r.exitCode).toBe(2);
  });

  test('allows an unmanaged session, worktree_gate false, other tools and bad stdin', async () => {
    expect((await gate({ env: { HERMIT_MANAGED: '' } })).exitCode).toBe(0);
    expect((await gate({ config: { worktree_gate: false } })).exitCode).toBe(0);
    expect((await gate({ stdin: JSON.stringify({ tool_name: 'Bash' }) })).exitCode).toBe(0);
    expect((await gate({ stdin: '{not json' })).exitCode).toBe(0);
  });
});
