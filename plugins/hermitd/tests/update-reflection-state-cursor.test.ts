// Cursor writes of update-reflection-state.ts, and the state-dir pin every write path shares.
//
// Usage: bun run test hermitd -- tests/update-reflection-state-cursor.test.ts   (from the repo root)

import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runScript, runPinnedScript } from './helpers/run';

// The fixture mirrors production layout: the hermit root is the scratch dir and
// the state file lives at <hermit>/state/reflection-state.json, which is what
// the pin's `state` bound accepts.
function withTmp(fn: (stateFile: string) => Promise<void> | void) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-reflcursor-'));
    fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
    try { await fn(path.join(dir, 'state', 'reflection-state.json')); }
    finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
  };
}

/** The hermit root for a state file produced by withTmp(). */
const rootOf = (stateFile: string) => path.dirname(path.dirname(stateFile));

describe('update-reflection-state --graduation-cursor', () => {
  async function runGrad(stateFile: string) {
    return runPinnedScript('update-reflection-state.ts', rootOf(stateFile), [stateFile, '--graduation-cursor']);
  }

  test('writes only counters.last_graduation_at, leaves last_run_at and last_quick_hash', withTmp(async (stateFile) => {
    const existing = {
      last_quick_hash: 'abc123',
      counters: { total_runs: 5, last_run_at: '2026-07-01T09:00:00.000Z' },
    };
    fs.writeFileSync(stateFile, JSON.stringify(existing, null, 2) + '\n');
    const r = await runGrad(stateFile);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe('OK\n');
    const after = JSON.parse(fs.readFileSync(stateFile, 'utf-8'));
    expect(after.last_quick_hash).toBe('abc123');
    expect(after.counters.total_runs).toBe(5);
    expect(after.counters.last_run_at).toBe('2026-07-01T09:00:00.000Z');
    expect(typeof after.counters.last_graduation_at).toBe('string');
    expect(after.counters.last_graduation_at).not.toBe(existing.counters.last_run_at);
  }));

  test('a failed write is a real failure: write_failed, exit 1', withTmp(async (stateFile) => {
    fs.mkdirSync(stateFile);
    const r = await runGrad(stateFile);
    expect(r.exitCode).toBe(1);
    expect(r.stdout).toBe('{"error":"write_failed"}\n');
  }));
});

// update-reflection-state.ts is reachable through a pre-approved
// `Bash(bun */scripts/update-reflection-state.ts*)` grant that covers every
// argument — the worst-shaped instance of this defect class, since its argv
// is a file path, not a directory (see docs/security.md § Script Argument
// Trust). Containment (assertUnderStateDir), not equality: a caller may
// legitimately pass a file several levels under the pinned root — but the root
// is <hermit>/state, not <hermit>, because every branch reads-with-fallback
// then rewrites whole and would otherwise overwrite operator-owned files.
describe('update-reflection-state: state-dir pin', () => {
  test('refuses a state file belonging to another project', withTmp(async (myStateFile) => {
    const victimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-reflcursor-victim-'));
    fs.mkdirSync(path.join(victimDir, 'state'), { recursive: true });
    const victimFile = path.join(victimDir, 'state', 'reflection-state.json');
    const before = JSON.stringify({ counters: { last_graduation_at: '2020-01-01' } });
    fs.writeFileSync(victimFile, before);
    try {
      // AGENT_DIR pins hermitDir() to my own project's dir; argv still names the victim file.
      const r = await runScript('update-reflection-state.ts', {
        args: [victimFile, '--graduation-cursor'],
        env: { AGENT_DIR: rootOf(myStateFile) },
      });
      expect(r.exitCode).toBe(1);
      expect(r.stdout).toStartWith('{"error":"foreign_state_dir:');
      expect(fs.readFileSync(victimFile, 'utf-8')).toBe(before);
    } finally {
      fs.rmSync(victimDir, { recursive: true, force: true });
    }
  }));

  // Containment against the hermit root alone was not enough: every write path
  // here parses with a fallback to {} and then rewrites the file whole, so an
  // in-project but non-state target is destroyed, not merged into.
  test('refuses an in-project file outside state/ (INSTRUCTIONS.md is not a counters blob)', withTmp(async (myStateFile) => {
    const root = rootOf(myStateFile);
    const operatorMd = path.join(root, 'INSTRUCTIONS.md');
    const before = '# Operator\n\nHand-curated context.\n';
    fs.writeFileSync(operatorMd, before);
    const r = await runScript('update-reflection-state.ts', {
      args: [operatorMd, JSON.stringify({ ran_with_candidates: false })],
      env: { AGENT_DIR: root },
    });
    expect(r.exitCode).toBe(1);
    expect(r.stdout).toStartWith('{"error":"foreign_state_dir:');
    expect(fs.readFileSync(operatorMd, 'utf-8')).toBe(before);
  }));
});
