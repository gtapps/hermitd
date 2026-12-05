import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { setupWorkdir, writeConfig } from './helpers/workdir';
import { runningClaudeVersion } from '../scripts/lib/running-cc';
import { transcriptDirFor } from '../scripts/lib/cc-compat';
import { claudeCodeVerdict, upgradeStalled } from '../scripts/doctor-check';
import { hostTarget } from '../scripts/lib/update-target-host';

const SESSION = '91bd22d0-265f-4b33-8750-e4b63e94482c';

/** A resident whose transcript was last written by `version`, under its own config dir. */
function resident(dir: string, versions: string[], runtime: Record<string, unknown> = {}): void {
  const configDir = path.join(dir, 'config');
  fs.writeFileSync(path.join(dir, '.hermit/state/runtime.json'),
    JSON.stringify({ version: 1, cc_session_id: SESSION, config_dir: configDir, ...runtime }));
  const tDir = transcriptDirFor(dir, configDir);
  fs.mkdirSync(tDir, { recursive: true });
  const lines = versions.map(version => JSON.stringify({ type: 'user', version }));
  lines.push(JSON.stringify({ type: 'queue-operation' }), 'not json');
  fs.writeFileSync(path.join(tDir, `${SESSION}.jsonl`), lines.join('\n') + '\n');
}

describe('runningClaudeVersion', () => {
  test('reads the newest version the session stamped on its transcript', () => {
    const wd = setupWorkdir();
    try {
      resident(wd.dir, ['2.1.335', '2.1.336']);
      expect(runningClaudeVersion(path.join(wd.dir, '.hermit'))).toBe('2.1.336');
    } finally { wd.cleanup(); }
  });

  test('null without a resident session, a transcript or a Claude Code executable', () => {
    const wd = setupWorkdir();
    try {
      expect(runningClaudeVersion(path.join(wd.dir, '.hermit'))).toBeNull();
      // This test process is bun, not Claude Code, so its executable does not count.
      fs.writeFileSync(path.join(wd.dir, '.hermit/state/runtime.json'),
        JSON.stringify({ cc_session_id: SESSION, config_dir: path.join(wd.dir, 'config'), session_pid: process.pid }));
      expect(runningClaudeVersion(path.join(wd.dir, '.hermit'))).toBeNull();
    } finally { wd.cleanup(); }
  });
});

describe('doctor claude-code verdict', () => {
  test('running below the minimum fails; the step depends on what is installed', () => {
    const restart = claudeCodeVerdict('2.1.336', '2.1.337', '2.1.337');
    expect(restart.status).toBe('fail');
    expect(restart.detail).toContain('hermitd is not loaded');
    expect(restart.detail).toContain('`hermitd restart`');
    expect(restart.detail).not.toContain('update Claude Code');
    expect(claudeCodeVerdict('2.1.336', '2.1.336', '2.1.337').detail).toContain('update Claude Code, then');
  });

  test('a newer install than the session warns; a current one is ok', () => {
    expect(claudeCodeVerdict('2.1.337', '2.1.338', '2.1.337').status).toBe('warn');
    expect(claudeCodeVerdict('2.1.337', '2.1.337', '2.1.337').status).toBe('ok');
    expect(claudeCodeVerdict(null, '2.1.337', '2.1.337').status).toBe('ok');
  });
});

describe('doctor stalled upgrade', () => {
  const now = Date.parse('2026-12-05T14:40:00Z');
  const entry = { claimed_at: '2026-12-05T14:01:28Z', claimer_version: '1.4.46', expect_version: '1.4.49' };
  test('an old claim by an older core copy is stalled', () => {
    expect(upgradeStalled(entry, now)).toBe(true);
  });
  test('a recent claim, or one the expected copy holds, is not', () => {
    expect(upgradeStalled({ ...entry, claimed_at: '2026-12-05T14:35:00Z' }, now)).toBe(false);
    expect(upgradeStalled({ ...entry, claimer_version: '1.4.49' }, now)).toBe(false);
    expect(upgradeStalled({ expect_version: '1.4.49' }, now)).toBe(false);
  });
});

describe('host update floor check', () => {
  // `claude --version` answers for the copy on disk; the resident session still runs the older one.
  test('blocks on the running version even when the installed one meets the minimum', async () => {
    const wd = setupWorkdir();
    const pathBefore = process.env.PATH;
    try {
      writeConfig(wd.dir, { tmux_session_name: 'hermit-test' });
      resident(wd.dir, ['2.1.336']);
      const bin = path.join(wd.dir, '.stub');
      fs.mkdirSync(bin);
      fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\necho "2.1.337 (Claude Code)"\n', { mode: 0o755 });
      process.env.PATH = `${bin}:${pathBefore}`;
      const target = hostTarget(wd.dir);
      expect(await target.floorVerdict('2.1.337', false)).toBe('block');
      expect(await target.floorVerdict('2.1.336', false)).toBe('ok');
    } finally {
      process.env.PATH = pathBefore;
      wd.cleanup();
    }
  });
});
